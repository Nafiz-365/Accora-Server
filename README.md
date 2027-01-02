# Accora Server — Backend API

**Live API:** https://accora-server.onrender.com ([Health Check](https://accora-server.onrender.com/api/health))  
**Frontend App:** https://accora-client-inky.vercel.app

Accora Server is the **Express 4 + MongoDB** REST API powering the [Accora accounting frontend](../Accora-Client/README.md). It handles user-scoped charts of accounts, default account seeding, and regular/adjusting double-entry journal entries with cryptographic JWT verification via Better Auth JWKS.

---

## Features

- **Stateless JWT Auth (`jose`):** Verifies bearer tokens against the frontend's remote JWKS endpoint (`/api/auth/jwks`) with issuer pinning.
- **Strict Tenant Isolation:** Every query, mutation, and journal line account lookup is scoped to `ownerId` extracted from the verified JWT `sub` claim.
- **Double-Entry Validation:** Enforces balanced journal entries (`|totalDebits - totalCredits| < 0.01`), strict `YYYY-MM-DD` dates, non-negative single-sided amounts, and 2–500 lines per entry.
- **Atomic Single-Document Writes:** Journal lines are embedded inside their parent entry document, so create/replace operations are atomic without requiring MongoDB multi-document transactions.
- **Safe Account Deletion:** Prevents deleting an account referenced by any journal entry (`409 Conflict`).
- **Idempotent Default Seeding:** Automatically inserts missing accounts from `default-accounts.json` (**143 accounts**) without overwriting custom accounts, gracefully handling concurrent duplicate-key requests.
- **Health & Status Endpoints:** Lightweight `GET /` status route and `GET /api/health` with a live MongoDB `ping`.

---

## Technology Stack

| Layer             | Technology                                                            |
| ----------------- | --------------------------------------------------------------------- |
| Runtime           | Node.js `>=20.19.0` (ES modules)                                      |
| Framework         | Express `^4.21.2`                                                     |
| Database          | MongoDB Node.js Driver `^7.10.0`                                      |
| Auth Verification | `jose` `^6.3.1` (`createRemoteJWKSet`, `jwtVerify`)                   |
| Middleware        | `cors` `^2.8.6`, `dotenv` `^16.4.7`, `express.json({ limit: "1mb" })` |

---

## Project Structure

```text
accora-server/
├── index.js                # Express app, auth middleware, validation, routes, indexes
├── default-accounts.json   # 143 default accounts (Asset, Liability, Equity, Revenue, Expense)
├── .env.example            # Environment variable template
├── .gitignore              # Git ignore rules
├── package.json            # Dependencies and scripts
└── README.md               # This file
```

---

## Requirements

- **Node.js** `20.19.0` or newer
- **npm**
- **MongoDB** (local instance or MongoDB Atlas)
- Running **Accora frontend** reachable at `CLIENT_URL` so JWKS verification works

---

## Local Setup

1. **Install dependencies:**

    ```powershell
    npm ci
    ```

2. **Create your environment file:**

    ```powershell
    Copy-Item .env.example .env
    ```

    Set `MONGODB_URI` and `CLIENT_URL`. Keep `.env` private and never commit it.

3. **Run the syntax check:**

    ```powershell
    npm run check
    ```

4. **Start the development server:**
    ```powershell
    npm run dev
    ```
    The API listens on `http://localhost:8000` by default (`Accora API listening on port 8000`).

---

## Environment Variables

| Variable      | Required    | Default                 | Description                                                                                                                          |
| ------------- | ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `MONGODB_URI` | Yes         | —                       | MongoDB connection URI (`mongodb://` or `mongodb+srv://`). Uses the `accora` database.                                               |
| `CLIENT_URL`  | Yes in prod | `http://localhost:3000` | Comma-separated allowed CORS origins. The **first** origin is used as the JWT `issuer` and JWKS base URL (`<origin>/api/auth/jwks`). |
| `PORT`        | No          | `8000`                  | TCP port (`1`–`65535`).                                                                                                              |

> The frontend's `BETTER_AUTH_SECRET` is **not** needed by this backend.

---

## API Reference

All `/api/*` endpoints except `GET /api/health` require:

```http
Authorization: Bearer <Better Auth JWT>
Content-Type: application/json
```

### Status & Health

| Method | Endpoint      | Auth   | Response                                                                    |
| ------ | ------------- | ------ | --------------------------------------------------------------------------- |
| `GET`  | `/`           | Public | `{ "status": "ok", "message": "Accora API is running" }`                    |
| `GET`  | `/api/health` | Public | Pings MongoDB; returns `{ "status": "ok", "message": "Server is running" }` |

### Accounts

| Method   | Endpoint                      | Description                                                            |
| -------- | ----------------------------- | ---------------------------------------------------------------------- |
| `GET`    | `/api/accounts`               | Lists all accounts owned by the authenticated user (sorted by `code`). |
| `POST`   | `/api/accounts`               | Creates a new account (`201 Created`).                                 |
| `PUT`    | `/api/accounts/:id`           | Updates an owned account (`404` if not found).                         |
| `DELETE` | `/api/accounts/:id`           | Deletes an owned account (`409` if referenced by any journal entry).   |
| `POST`   | `/api/accounts/seed-defaults` | Inserts missing default accounts from `default-accounts.json`.         |

**Create / Update Account Payload:**

```json
{
    "code": "1001",
    "name": "Cash - Bank",
    "type": "asset"
}
```

Valid `type` values: `asset`, `liability`, `equity`, `revenue`, `expense`.

### Journal Entries

| Method   | Endpoint                                  | Description                                                                                                 |
| -------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/journal-entries?is_adjusting=false` | Lists regular entries (`is_adjusting=true` for adjusting entries), sorted by `date` desc, `createdAt` desc. |
| `POST`   | `/api/journal-entries`                    | Creates a regular or adjusting entry (`201 Created`).                                                       |
| `PUT`    | `/api/journal-entries/:id`                | Replaces an owned entry, preserving `createdAt` and setting `updatedAt`.                                    |
| `DELETE` | `/api/journal-entries/:id`                | Deletes an owned entry (`404` if not found).                                                                |

**Create / Update Journal Entry Payload:**

```json
{
    "date": "2026-01-31",
    "description": "Monthly office rent",
    "isAdjusting": false,
    "lines": [
        { "accountId": 1, "debit": 500, "credit": 0 },
        { "accountId": 2, "debit": 0, "credit": 500 }
    ]
}
```

---

## Validation & Error Codes

- **Accounts:** `code` (required, ≤ 32 chars, unique per user), `name` (required, ≤ 160 chars), valid `type`.
- **Journal Entries:**
    - `date`: strict ISO `YYYY-MM-DD` format representing a real calendar date.
    - `description`: required, ≤ 500 chars.
    - `isAdjusting`: boolean.
    - `lines`: 2 to 500 lines; each must reference an existing owned account and contain a finite positive amount on exactly one side (debit **or** credit, never both, never zero).
    - Balance check: `Math.abs(totalDebits - totalCredits) < 0.01`.
- **HTTP Status Codes:** `200` OK, `201` Created, `400` Validation error, `401` Missing/invalid/expired JWT, `404` Not found, `409` Conflict (duplicate code or account in use), `413` Payload > 1 MB, `500` Unexpected server error.

---

## Database Schema & Indexes (`accora` database)

| Collection        | Purpose                                                 | Indexes                                                                                                               |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `accounts`        | User-scoped chart of accounts                           | Unique `{ id: 1 }`, Unique `{ ownerId: 1, code: 1 }`                                                                  |
| `journal_entries` | Regular & adjusting entries with embedded `lines`       | Unique `{ id: 1 }`, `{ ownerId: 1, isAdjusting: 1, date: -1, createdAt: -1 }`, `{ ownerId: 1, "lines.accountId": 1 }` |
| `counters`        | Atomic integer sequences (`accounts`, `journalEntries`) | Default `_id`                                                                                                         |

### Default Chart of Accounts (`default-accounts.json`)

**143 accounts** pre-configured across all 5 categories:

- **Assets (`1000`–`1052`):** 35 (including Accumulated Depreciation contra-accounts)
- **Liabilities (`2000`–`2033`):** 29
- **Equity (`3000`–`3011`):** 12 (including Treasury Stock, Owner's Drawings, Dividends Declared)
- **Revenue (`4000`–`4023`):** 20 (including Sales Returns, Discounts, Refunds)
- **Expenses (`5000`–`5035`):** 47 (including dotted sub-accounts such as `5010.1`)

Better Auth collections live in the same `accora` database and are managed by the frontend.

---

## Scripts

```powershell
npm run dev     # Start with Node --watch auto-reload
npm start       # Start production server
npm run check   # Run syntax validation (node --check index.js)
```

---

## Deployment Checklist

1. Use **Node.js `>=20.19.0`** and let the host supply `PORT` (defaults to `8000`).
2. Store `MONGODB_URI` in the hosting platform's secret manager; restrict MongoDB Atlas network access and enable backups.
3. Set `CLIENT_URL` to the exact deployed HTTPS frontend URL (no trailing slash). The server must be able to reach `<CLIENT_URL>/api/auth/jwks`.
4. Point the frontend's `API_BASE_URL` to this server's public HTTPS URL.
5. Verify:
    - `GET /` returns `{ "status": "ok", "message": "Accora API is running" }`
    - `GET /api/health` returns `{ "status": "ok", "message": "Server is running" }`
    - Unauthenticated `GET /api/accounts` returns `401`
    - Authenticated sign-up → seed defaults → create balanced entry → delete conflict check all work end-to-end.

    