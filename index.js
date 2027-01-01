import cors from "cors";
import "dotenv/config";
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { MongoClient } from "mongodb";
import { readFile } from "node:fs/promises";

const PORT = Number(process.env.PORT || 8000);
const MONGODB_URI = process.env.MONGODB_URI?.trim();
const CLIENT_URL = process.env.CLIENT_URL?.trim() || "http://localhost:3000";
const CLIENT_URLS = CLIENT_URL.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("PORT must be a valid TCP port.");
}
if (!MONGODB_URI) {
    throw new Error("MONGODB_URI is required.");
}
if (!/^mongodb(?:\+srv)?:\/\//.test(MONGODB_URI)) {
    throw new Error(
        "MONGODB_URI must start with mongodb:// or mongodb+srv://.",
    );
}
if (CLIENT_URLS.length === 0) {
    throw new Error("CLIENT_URL must contain at least one allowed origin.");
}

const defaultAccounts = JSON.parse(
    await readFile(new URL("./default-accounts.json", import.meta.url), "utf8"),
);
const app = express();
const mongoClient = new MongoClient(MONGODB_URI);
let accounts;
let journalEntries;
let counters;
let database;
const jwks = createRemoteJWKSet(new URL("/api/auth/jwks", CLIENT_URLS[0]));

app.use(
    cors({
        origin(origin, callback) {
            callback(null, !origin || CLIENT_URLS.includes(origin));
        },
    }),
);
app.use(express.json({ limit: "1mb" }));

const asyncHandler = (handler) => (req, res, next) =>
    Promise.resolve(handler(req, res, next)).catch(next);

const nextIds = async (name, count) => {
    if (count < 1) return [];
    const result = await counters.findOneAndUpdate(
        { _id: name },
        { $inc: { value: count } },
        { upsert: true, returnDocument: "after", includeResultMetadata: false },
    );
    if (!result || !Number.isSafeInteger(result.value)) {
        throw new Error(`Could not allocate ${name} IDs.`);
    }
    const firstId = result.value - count + 1;
    return Array.from({ length: count }, (_, index) => firstId + index);
};

const authenticateToken = asyncHandler(async (req, res, next) => {
    const [scheme, token] = (req.get("authorization") || "").split(/\s+/, 2);
    if (scheme?.toLowerCase() !== "bearer" || !token) {
        return res.status(401).json({ error: "Access token required" });
    }

    let payload;
    try {
        ({ payload } = await jwtVerify(token, jwks, {
            issuer: CLIENT_URLS[0],
        }));
    } catch {
        return res.status(401).json({ error: "Invalid or expired token" });
    }

    if (
        typeof payload.sub !== "string" ||
        typeof payload.email !== "string" ||
        !payload.email.trim()
    ) {
        return res.status(401).json({ error: "Invalid or expired token" });
    }

    req.authUser = {
        sub: payload.sub,
        email: payload.email,
        name: typeof payload.name === "string" ? payload.name : payload.email,
    };
    next();
});

const accountTypes = new Set([
    "asset",
    "liability",
    "equity",
    "revenue",
    "expense",
]);

const readAccountInput = (body) => {
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const type = body?.type;

    if (!code || !name || !accountTypes.has(type)) {
        return { error: "Code, name, and a valid account type are required." };
    }
    if (code.length > 32 || name.length > 160) {
        return { error: "Account code or name is too long." };
    }
    return { value: { code, name, type } };
};

const isValidIsoDate = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    return (
        !Number.isNaN(parsed.getTime()) &&
        parsed.toISOString().slice(0, 10) === value
    );
};

const readJournalInput = (body) => {
    const { date, description, isAdjusting, lines } = body || {};
    if (
        !isValidIsoDate(date) ||
        typeof description !== "string" ||
        !description.trim() ||
        description.trim().length > 500 ||
        typeof isAdjusting !== "boolean" ||
        !Array.isArray(lines) ||
        lines.length < 2 ||
        lines.length > 500
    ) {
        return {
            error: "A valid date, description, adjusting flag, and at least 2 journal lines are required.",
        };
    }

    let totalDebits = 0;
    let totalCredits = 0;
    const normalizedLines = [];
    for (const line of lines) {
        const accountId = Number(line?.accountId);
        const debit =
            typeof line?.debit === "number" ||
            (typeof line?.debit === "string" && line.debit.trim() !== "")
                ? Number(line.debit)
                : Number.NaN;
        const credit =
            typeof line?.credit === "number" ||
            (typeof line?.credit === "string" && line.credit.trim() !== "")
                ? Number(line.credit)
                : Number.NaN;
        if (
            !Number.isSafeInteger(accountId) ||
            accountId < 1 ||
            !Number.isFinite(debit) ||
            !Number.isFinite(credit) ||
            debit < 0 ||
            credit < 0 ||
            (debit > 0 && credit > 0) ||
            (debit === 0 && credit === 0)
        ) {
            return {
                error: "Each journal line must have a valid account and amount.",
            };
        }
        totalDebits += debit;
        totalCredits += credit;
        normalizedLines.push({ accountId, debit, credit });
    }

    if (Math.abs(totalDebits - totalCredits) >= 0.01) {
        return { error: "Total debits must equal total credits." };
    }

    return {
        value: {
            date,
            description: description.trim(),
            isAdjusting,
            lines: normalizedLines,
        },
    };
};

const getOwnedAccounts = async (user, lines) => {
    const ids = [...new Set(lines.map((line) => line.accountId))];
    const owned = await accounts
        .find({ ownerId: user.sub, id: { $in: ids } })
        .toArray();
    if (owned.length !== ids.length) return null;
    return new Map(owned.map((account) => [account.id, account]));
};

const formatJournalEntry = (entry, accountById) => ({
    id: entry.id,
    date: entry.date,
    description: entry.description,
    isAdjusting: entry.isAdjusting,
    lines: entry.lines.map((line) => ({
        id: line.id,
        accountId: String(line.accountId),
        accountName: accountById.get(line.accountId)?.name || "",
        debit: String(line.debit),
        credit: String(line.credit),
    })),
    createdAt: entry.createdAt,
});

const seedUserAccounts = async (user) => {
    const existing = await accounts
        .find({ ownerId: user.sub }, { projection: { code: 1 } })
        .toArray();
    const existingCodes = new Set(existing.map((account) => account.code));
    const missing = defaultAccounts.filter(
        (account) => !existingCodes.has(account.code),
    );
    if (missing.length === 0) return 0;

    const ids = await nextIds("accounts", missing.length);
    const createdAt = new Date().toISOString();
    try {
        await accounts.insertMany(
            missing.map((account, index) => ({
                id: ids[index],
                ownerId: user.sub,
                ...account,
                balance: 0,
                created_at: createdAt,
            })),
            { ordered: false },
        );
        return missing.length;
    } catch (error) {
        const writeErrors = Array.isArray(error?.writeErrors)
            ? error.writeErrors
            : [];
        const onlyDuplicateKeys =
            error?.code === 11000 &&
            (writeErrors.length === 0 ||
                writeErrors.every((writeError) => writeError?.code === 11000));
        if (onlyDuplicateKeys) {
            return error?.result?.insertedCount ?? 0;
        }
        throw error;
    }
};

app.get("/", (req, res) => {
    res.json({ status: "ok", message: "Accora API is running" });
});

app.get(
    "/api/health",
    asyncHandler(async (req, res) => {
        await database.command({ ping: 1 });
        res.json({ status: "ok", message: "Server is running" });
    }),
);

app.get(
    "/api/accounts",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const result = await accounts
            .find({ ownerId: req.authUser.sub })
            .sort({ code: 1 })
            .toArray();
        res.json(
            result.map(({ _id, ownerId, user_id, ...account }) => account),
        );
    }),
);

app.post(
    "/api/accounts",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const parsed = readAccountInput(req.body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const account = {
            id: (await nextIds("accounts", 1))[0],
            ownerId: req.authUser.sub,
            ...parsed.value,
            balance: 0,
            created_at: new Date().toISOString(),
        };
        await accounts.insertOne(account);
        const { _id, ownerId, ...response } = account;
        res.status(201).json(response);
    }),
);

app.put(
    "/api/accounts/:id",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        const parsed = readAccountInput(req.body);
        if (!Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ error: "Invalid account ID." });
        }
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const result = await accounts.findOneAndUpdate(
            { id, ownerId: req.authUser.sub },
            { $set: parsed.value },
            { returnDocument: "after", includeResultMetadata: false },
        );
        if (!result)
            return res.status(404).json({ error: "Account not found." });
        const { _id, ownerId, user_id, ...response } = result;
        res.json(response);
    }),
);

app.delete(
    "/api/accounts/:id",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ error: "Invalid account ID." });
        }

        const account = await accounts.findOne({
            id,
            ownerId: req.authUser.sub,
        });
        if (!account)
            return res.status(404).json({ error: "Account not found." });

        const referenced = await journalEntries.findOne({
            ownerId: req.authUser.sub,
            "lines.accountId": id,
        });
        if (referenced) {
            return res.status(409).json({
                error: "This account is used by a journal entry and cannot be deleted.",
            });
        }

        await accounts.deleteOne({ _id: account._id });
        res.json({ message: "Account deleted successfully" });
    }),
);

app.post(
    "/api/accounts/seed-defaults",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const seeded = await seedUserAccounts(req.authUser);
        res.json({
            message:
                seeded === 0
                    ? "All default accounts already exist"
                    : `Seeded ${seeded} missing default accounts`,
            seeded,
            total: defaultAccounts.length,
        });
    }),
);

app.get(
    "/api/journal-entries",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const isAdjusting = req.query.is_adjusting === "true";
        const entries = await journalEntries
            .find({ ownerId: req.authUser.sub, isAdjusting })
            .sort({ date: -1, createdAt: -1 })
            .toArray();
        const accountIds = [
            ...new Set(
                entries.flatMap((entry) =>
                    entry.lines.map((line) => line.accountId),
                ),
            ),
        ];
        const ownedAccounts = await accounts
            .find({ ownerId: req.authUser.sub, id: { $in: accountIds } })
            .toArray();
        const accountById = new Map(
            ownedAccounts.map((account) => [account.id, account]),
        );
        res.json(
            entries.map((entry) => formatJournalEntry(entry, accountById)),
        );
    }),
);

app.post(
    "/api/journal-entries",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const parsed = readJournalInput(req.body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const accountById = await getOwnedAccounts(
            req.authUser,
            parsed.value.lines,
        );
        if (!accountById) {
            return res
                .status(400)
                .json({ error: "One or more accounts were not found." });
        }

        const entry = {
            id: (await nextIds("journalEntries", 1))[0],
            ownerId: req.authUser.sub,
            ...parsed.value,
            lines: parsed.value.lines.map((line, index) => ({
                id: index + 1,
                ...line,
            })),
            createdAt: new Date().toISOString(),
        };
        await journalEntries.insertOne(entry);
        res.status(201).json(formatJournalEntry(entry, accountById));
    }),
);

app.put(
    "/api/journal-entries/:id",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        const parsed = readJournalInput(req.body);
        if (!Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ error: "Invalid journal entry ID." });
        }
        if (parsed.error) return res.status(400).json({ error: parsed.error });

        const existing = await journalEntries.findOne({
            id,
            ownerId: req.authUser.sub,
        });
        if (!existing) {
            return res.status(404).json({ error: "Journal entry not found." });
        }

        const accountById = await getOwnedAccounts(
            req.authUser,
            parsed.value.lines,
        );
        if (!accountById) {
            return res
                .status(400)
                .json({ error: "One or more accounts were not found." });
        }

        const entry = {
            ...existing,
            ...parsed.value,
            lines: parsed.value.lines.map((line, index) => ({
                id: index + 1,
                ...line,
            })),
            updatedAt: new Date().toISOString(),
        };
        await journalEntries.replaceOne(
            { _id: existing._id, ownerId: req.authUser.sub },
            entry,
        );
        res.json(formatJournalEntry(entry, accountById));
    }),
);

app.delete(
    "/api/journal-entries/:id",
    authenticateToken,
    asyncHandler(async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id < 1) {
            return res.status(400).json({ error: "Invalid journal entry ID." });
        }
        const result = await journalEntries.deleteOne({
            id,
            ownerId: req.authUser.sub,
        });
        if (result.deletedCount === 0) {
            return res.status(404).json({ error: "Journal entry not found." });
        }
        res.json({ message: "Journal entry deleted successfully" });
    }),
);

app.use((req, res) => {
    res.status(404).json({ error: "Route not found." });
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.type === "entity.parse.failed") {
        return res
            .status(400)
            .json({ error: "Request body must be valid JSON." });
    }
    if (error?.type === "entity.too.large") {
        return res.status(413).json({ error: "Request body is too large." });
    }
    if (error?.code === 11000) {
        return res
            .status(409)
            .json({ error: "A conflicting record already exists." });
    }
    console.error("API request failed:", error);
    res.status(500).json({ error: "An unexpected server error occurred." });
});

const start = async () => {
    await mongoClient.connect();
    database = mongoClient.db("accora");
    accounts = database.collection("accounts");
    journalEntries = database.collection("journal_entries");
    counters = database.collection("counters");

    await Promise.all([
        accounts.createIndex({ id: 1 }, { unique: true }),
        accounts.createIndex({ ownerId: 1, code: 1 }, { unique: true }),
        journalEntries.createIndex({ id: 1 }, { unique: true }),
        journalEntries.createIndex({
            ownerId: 1,
            isAdjusting: 1,
            date: -1,
            createdAt: -1,
        }),
        journalEntries.createIndex({ ownerId: 1, "lines.accountId": 1 }),
    ]);

    app.listen(PORT, () => {
        console.log(`Accora API listening on port ${PORT}`);
    });
};

start().catch(async (error) => {
    console.error("Failed to start Accora API:", error.message);
    await mongoClient.close().catch(() => {});
    process.exitCode = 1;
});
