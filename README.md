# Accora Server

Accora Server is the Express API for accounting data used by the Accora
frontend. It stores user-scoped accounts and regular/adjusting journal entries
in MongoDB.

The browser must call the Next.js same-origin backend-for-frontend (BFF) at
`/api/backend`. The BFF validates the Better Auth session and forwards requests
to this API with a signed bearer token. Do not expose database credentials or
Better Auth signing secrets to the browser.

## Technology and requirements

- Node.js 20.19 or newer
- Express 4
- MongoDB
- `jose` for JWT verification against the frontend's JWKS endpoint

## Local development

1. Install dependencies:

   ```powershell
   npm ci
   ```

2. Create a local environment file:

   ```powershell
   Copy-Item .env.example .env
   ```

3. Set `MONGODB_URI` and `CLIENT_URL` as described in
   [Configuration](#configuration). The frontend must be configured and
   available at the `CLIENT_URL` origin so the API can retrieve its JWKS.

4. Start the server:

   ```powershell
   npm run dev
   ```

The API listens on port `8000` by default. Start the frontend separately; its
BFF defaults to `http://localhost:8000`. For a production start, run:

```powershell
npm start
```

## Configuration

Copy `.env.example` to `.env`. Do not commit `.env` or share its values.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB connection string. The API uses the `accora` database. |
| `CLIENT_URL` | Yes for production | Allowed frontend origin(s), used for CORS and JWT JWKS discovery. Defaults to `http://localhost:3000` in code. |
| `PORT` | No | HTTP listen port. Defaults to `8000`. |

`CLIENT_URL` accepts a comma-separated origin list for CORS. JWT verification
loads JWKS from the first configured origin, so use the canonical Better Auth
issuer origin first; for a typical production deployment, configure one
frontend origin. The frontend's `BETTER_AUTH_SECRET` is not needed by this
API.

## API

All application endpoints are under `/api`. Except for `GET /api/health`,
they require:

```http
Authorization: Bearer <Better Auth JWT>
Content-Type: application/json
```

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Checks API availability and MongoDB connectivity. |
| `GET` | `/api/accounts` | Lists accounts owned by the authenticated user. |
| `POST` | `/api/accounts` | Creates an account. |
| `PUT` | `/api/accounts/:id` | Updates an owned account. |
| `DELETE` | `/api/accounts/:id` | Deletes an owned account if no journal entry references it. |
| `POST` | `/api/accounts/seed-defaults` | Adds missing default accounts for the user. Existing account codes are not replaced. |
| `GET` | `/api/journal-entries?is_adjusting=false` | Lists regular entries. Use `is_adjusting=true` for adjusting entries. |
| `POST` | `/api/journal-entries` | Creates a regular or adjusting journal entry. |
| `PUT` | `/api/journal-entries/:id` | Replaces an owned journal entry. |
| `DELETE` | `/api/journal-entries/:id` | Deletes an owned journal entry. |

### Request examples

Create an account:

```json
{
  "code": "1001",
  "name": "Cash - Bank",
  "type": "asset"
}
```

Create a journal entry:

```json
{
  "date": "2026-01-31",
  "description": "Record monthly rent",
  "isAdjusting": false,
  "lines": [
    { "accountId": 1, "debit": 500, "credit": 0 },
    { "accountId": 2, "debit": 0, "credit": 500 }
  ]
}
```

Account types are `asset`, `liability`, `equity`, `revenue`, and `expense`.
Journal `accountId` values must refer to accounts owned by the authenticated
user.

### Validation and responses

- Account code and name are required; code is limited to 32 characters and
  name to 160 characters. Account codes are unique per user.
- Journal descriptions are required and limited to 500 characters.
- Journal entries require a valid date, an `isAdjusting` boolean, and between
  2 and 500 lines.
- Each journal line requires an existing owned account and a finite,
  non-negative amount on exactly one side; the amount cannot be zero.
- Total debits and credits must differ by less than `0.01`. A difference of
  exactly one cent is rejected.
- Validation errors return `400`; missing/invalid credentials return `401`;
  disallowed mutating origins return `403`; missing records return `404`;
  conflicting records return `409`; unexpected server failures return `500`.
- Successful create operations return `201`; successful reads and updates
  return `200`.

## Data model and operational behavior

- Collections: `accounts`, `journal_entries`, and `counters`. Better Auth
  records are managed by the frontend's Better Auth integration.
- Each accounting record includes an owner ID derived from the verified JWT.
  Reads and mutations are restricted to that owner.
- Journal lines are stored in the same MongoDB document as their entry, so
  saving or replacing one entry is a single-document atomic write. The
  application does not require multi-document MongoDB transactions.
- Startup creates unique ID indexes, per-user account-code uniqueness, and
  indexes used for journal listing and account-reference checks.
- `GET /api/health` pings MongoDB; it is an operational health endpoint, not
  an authentication check.
- Default chart-of-account definitions are maintained in
  `default-accounts.json`.

## Checks

```powershell
npm run check
```

This runs Node's syntax check for `index.js`. There is currently no automated
backend test suite or CI workflow; syntax checking does not replace API,
authentication, database, or deployment smoke tests.

## Deployment checklist

- Run the API on a supported Node.js version and set `PORT` as required by the
  hosting platform.
- Keep `MONGODB_URI` in the platform's secret manager; restrict database
  network access and enable backups.
- Set `CLIENT_URL` to the canonical HTTPS frontend origin. Ensure the backend
  can reach that origin's `/api/auth/jwks`.
- Set the frontend's server-side `API_BASE_URL` to the backend origin and
  confirm the BFF can reach it.
- Put the API behind HTTPS at the ingress/load balancer and limit CORS to
  trusted frontend origins.
- Confirm health, JWT verification, ownership isolation, and representative
  account/journal operations with a dedicated test user after deployment.
