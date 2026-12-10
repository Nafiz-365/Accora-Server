# Accora Server

Express API for the Accora Next.js accounting frontend. The browser calls the
same-origin Next.js BFF at `/api/backend`; the BFF forwards requests to this
server at `/api/*`.

## Requirements

- Node.js 20.19 or newer
- MongoDB (local or MongoDB Atlas)

## Setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`.
3. Set `MONGODB_URI` and `CLIENT_URL`. The API uses the `accora` database on
   the configured MongoDB cluster, matching the frontend Better Auth instance.
4. Start the API with `npm run dev` or `npm start`. The frontend Next.js app
   must also be running so the API can retrieve its Better Auth JWKS.

The default API port is `8000`, matching the Accora BFF default. In the
frontend's `.env`, set `API_BASE_URL=http://localhost:8000` if it is not
already set.

## API

- `GET /api/health`
- `GET|POST /api/accounts`
- `PUT|DELETE /api/accounts/:id`
- `POST /api/accounts/seed-defaults`
- `GET|POST /api/journal-entries`
- `PUT|DELETE /api/journal-entries/:id`

Protected routes require a Better Auth JWT in
`Authorization: Bearer <token>`. The API verifies tokens using
`CLIENT_URL/api/auth/jwks`; `BETTER_AUTH_SECRET` belongs in the frontend
environment and is not required by this API. Accounts and journal entries are
scoped to the authenticated Better Auth user. Journal lines are stored with
their entry in one MongoDB document so each entry write is atomic. MongoDB
transactions are not required.
