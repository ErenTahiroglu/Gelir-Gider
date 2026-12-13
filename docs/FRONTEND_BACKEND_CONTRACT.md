# Frontend–Backend Contract

**Status:** Pre-frontend backend foundation established (Checkpoint 7B.0).
Financial HTTP product surface is IN PROGRESS (7B.1–7B.9).
This document reflects **only currently implemented truth** plus clearly-labelled planned work.

---

## 1. Locked Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│  Cloudflare Worker  (gelir-gider-api, single origin)             │
│                                                                  │
│   ┌───────────────────────────────────────────────────────────┐  │
│   │  Hono application                                         │  │
│   │  GET  /health, /ready                                     │  │
│   │  /auth/*   (WebAuthn/Passkey, session, bootstrap)         │  │
│   │  /budget-v2/*  (checkpoint timeline, decision center,     │  │
│   │                 recommendation feedback)                  │  │
│   │  [future] /transactions/*, /income/*, …  (7B.1–7B.9)     │  │
│   │  [future] static frontend assets served on same origin   │  │
│   └───────────────────────────────────────────────────────────┘  │
│                                │                                 │
│              ┌─────────────────┼─────────────────┐              │
│              ▼                 ▼                 ▼              │
│       Neon PostgreSQL    Cloudflare R2     Cloudflare            │
│       (DATABASE_URL)     (BACKUP_BUCKET)   Rate Limiter          │
│                                            (AUTH_RATE_LIMITER)   │
│                                            Cron triggers          │
│                                            (0 * * * * ; 17 2 * * *)│
└──────────────────────────────────────────────────────────────────┘
```

**Invariants that must never be broken:**

- There is exactly **one** Cloudflare Worker. There is no separate API origin.
- The future web frontend will be served as static assets on that **same** Worker/origin.
- There is no Vercel, Render, or any other adapter origin.
- There is no permissive CORS (`Access-Control-Allow-Origin: *`).
- The Worker is deployed via `wrangler deploy` from the monorepo root.
- Database: Neon PostgreSQL over `DATABASE_URL` (hyperdrive or direct connection string).
- Encrypted backups: Cloudflare R2 (`BACKUP_BUCKET` binding), AES-256-GCM.
- Cron schedules: hourly (`0 * * * *`) for notification scheduler + budget checkpoint
  processor; daily at 02:17 UTC (`17 2 * * *`) for encrypted database backup.

---

## 2. Session and Authentication Model

### Cookie

The session token is issued as an `__Host-` prefixed cookie:

```
Set-Cookie: __Host-gg_session=<base64url-token>;
            Path=/;
            Secure;
            HttpOnly;
            SameSite=Strict;
            Max-Age=2592000
```

**All of these attributes are mandatory and immutable:**

| Attribute | Value | Reason |
|-----------|-------|--------|
| `__Host-` prefix | required | Locks the cookie to the exact origin; rejects any `Domain` attribute |
| `Path=/` | required | Must accompany `__Host-` |
| `Secure` | required | HTTPS only; must accompany `__Host-` |
| `HttpOnly` | required | Not accessible to JavaScript |
| `SameSite=Strict` | required | Defence-in-depth against cross-site sends |
| No `Domain` attribute | required | `__Host-` enforces this; never add one |
| `Max-Age=2592000` | 30 days | Absolute session TTL |

On logout, the server clears the cookie with `Max-Age=0` and the same security flags.

### Authentication Method

- **WebAuthn / Passkey** (FIDO2) — no passwords.
- `WEBAUTHN_RP_ID`, `WEBAUTHN_RP_NAME`, `WEBAUTHN_ORIGIN` configured per deployment.
- Bootstrap: one-time operator token (`BOOTSTRAP_TOKEN_HASH`) seeds the first user.
- Recovery: time-limited recovery codes for emergency account access.

### Frontend Responsibility

- The frontend must **never** read or copy the session cookie value (it is `HttpOnly`).
- The frontend must send cookies on every API request (standard browser behavior with
  same-origin requests — no `credentials: "include"` is needed; same-origin is default).
- The frontend must **never** manufacture or forge the session cookie.

---

## 3. Same-Origin Mutation / CSRF Rule

> **Every POST, PUT, PATCH, or DELETE request must include an `Origin` header
> whose value exactly equals the application origin (`WEBAUTHN_ORIGIN`).**

This applies to **all** product routes including the existing `/auth/*` and `/budget-v2/*`
families and every future domain router.

**Details:**

- Enforced server-side by `sameOriginMutationGuard()` (`src/http/transport.ts`) on all
  `budgetV2Router` routes, and by an equivalent inline guard on all `/auth` POST routes.
- Safe methods (`GET`, `HEAD`, `OPTIONS`) are not checked.
- A request missing `Origin` or carrying a different `Origin` receives `403 INVALID_ORIGIN`
  before any auth check, rate limit, or body parsing.
- This is **not** a CORS mechanism. No `Access-Control-*` headers are added.
- The application origin is read from config (`WEBAUTHN_ORIGIN`), never hard-coded, so
  local development against `http://localhost:8787` works without any special handling.

**In-browser same-origin requests carry `Origin` automatically.** The guard is
defence-in-depth; it does not require the frontend to do anything special beyond being
served on the same origin.

---

## 4. Implemented Route Families

All routes respond with `Content-Type: application/json`.

### 4.1 Readiness Probes

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/health` | None | Returns `{"status":"ok","service":"gelir-gider-api"}` |
| `GET` | `/ready` | None | Executes `SELECT 1`; returns `{"status":"ready"}` or `{"status":"not_ready"}` + 503 |

These routes are intentionally public (no session required).

### 4.2 Authentication (`/auth/*`)

All POST routes on `/auth/*` require `Origin: <WEBAUTHN_ORIGIN>`, `Content-Type: application/json`,
and pass through the rate limiter for pre-auth paths.
All routes set `Cache-Control: no-store`.

| Method | Path | Auth Required | Description |
|--------|------|---------------|-------------|
| `POST` | `/auth/bootstrap/authorize` | Bootstrap token | One-time operator bootstrap: issues enrollment grant |
| `POST` | `/auth/recovery/authorize` | Recovery code | Emergency access: issues enrollment grant from recovery code |
| `POST` | `/auth/passkey/enrollment/options` | Enrollment grant | Returns WebAuthn registration options |
| `POST` | `/auth/passkey/enrollment/verify` | Enrollment grant | Completes passkey registration, creates session |
| `POST` | `/auth/passkey/authentication/options` | None (public) | Returns WebAuthn authentication options for a username |
| `POST` | `/auth/passkey/authentication/verify` | None (public) | Verifies passkey assertion, creates session |
| `GET` | `/auth/status` | None (public) | Returns bootstrapped status: `{"bootstrapped":bool}` |
| `GET` | `/auth/session` | Session cookie | Returns session info: `{"userId":"<uuid>","expiresAt":"<ISO>"}` |
| `POST` | `/auth/logout` | Session cookie | Revokes session, clears cookie; returns `{"ok":true}` |

### 4.3 Budget V2 (`/budget-v2/*`)

All routes require:
- `Origin: <WEBAUTHN_ORIGIN>` on mutating methods (POST)
- A valid session cookie (`__Host-gg_session`)
- User identity is derived **only** from the session — never from a body field, query param,
  path segment, or custom header

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/budget-v2/checkpoints` | Returns the authenticated user's checkpoint timeline |
| `GET` | `/budget-v2/checkpoints/:paymentEventId/decision-center` | Returns the Decision Center view for a checkpoint |
| `POST` | `/budget-v2/checkpoints/:paymentEventId/recommendations/:recommendationId/feedback` | Creates recommendation feedback (first revision) |
| `POST` | `/budget-v2/recommendations/:recommendationId/feedback/revisions` | Appends a new revision to existing recommendation feedback |

### 4.4 Transactions (`/transactions/*`)

All exposed routes are **READ-ONLY** in Checkpoint 7B.1-R1.
Generic mutation routes (`POST /transactions`, `POST /transactions/:transactionId/revisions`, `POST /transactions/:transactionId/void`) are **NOT IMPLEMENTED / NOT YET EXPOSED** at the HTTP boundary. Specialized financial domains (Income, Credit Cards, People, Rewards, Campaigns, Goals, Midas, Long-Term Investment, Month-Close, Imports) retain strict mutation authority over their own transactions and ledger accounts to prevent domain bypass.

All routes require:
- Session authentication (`__Host-gg_session` cookie)
- User identity derived **strictly** from session (`c.get("auth").userId`)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/transactions` | Keyset-paginated list of current effective transactions (`limit`, `status`, `kind`, `beforeOccurredAt`, `beforeTransactionId`) |
| `GET` | `/transactions/:transactionId` | Single canonical transaction current effective state |
| `GET` | `/transactions/:transactionId/revisions` | Keyset-paginated revision audit history (`limit`, `beforeRevisionNo`) |

### 4.5 Ledger (`/ledger/*`)

Exposes safe **ledger account definition metadata provisioning** (`POST /ledger/accounts`) and bounded balance reads (`GET /ledger/accounts`, `GET /ledger/accounts/:accountId/balance`). Raw journal write endpoints (`/ledger/entries`, `/ledger/post`, `/ledger/journal`, `/ledger/reverse`) and transaction mutations remain **strictly forbidden** and do not exist on the HTTP surface.

All routes require:
- Session authentication (`__Host-gg_session` cookie)
- User identity derived **strictly** from session (`c.get("auth").userId`)
- Mutating methods (`POST`) require `sameOriginMutationGuard()` with `Origin: <WEBAUTHN_ORIGIN>` and strict closed bodies.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/ledger/accounts` | List of ledger account balances (`includeArchived`, `asOf`) |
| `GET` | `/ledger/accounts/:accountId/balance` | Single ledger account balance (`asOf`) |
| `POST` | `/ledger/accounts` | Safe product ledger account provisioning (`ASSET` \| `INCOME`) with natural-key replay |

### 4.6 Income (`/income/*`)

Specialized domain for income management (sources, monthly entitlements, realized receipts, attribution settlements, and baseline monthly reference income). All mutating endpoints are guarded with `sameOriginMutationGuard()` and require session authentication.

All routes require:
- Session authentication (`__Host-gg_session` cookie)
- User identity derived **strictly** from session (`c.get("auth").userId`)
- Mutating methods (POST) require `Origin: <WEBAUTHN_ORIGIN>` and closed bodies.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/income/sources` | Keyset-paginated list of income sources (`limit`, `includeArchived`, `beforeCreatedAt`, `beforeSourceId`) |
| `GET` | `/income/sources/:sourceId` | Single income source detail |
| `POST` | `/income/sources` | Create income source with natural-key replay against `(userId, code)` |
| `POST` | `/income/sources/:sourceId/archive` | State-idempotently archive an income source |
| `GET` | `/income/entitlements` | Keyset-paginated list of income entitlements (`sourceId`, `periodMonthFrom`, `periodMonthUntil`, `overdueAsOf`, `limit`, `beforePeriodMonth`, `beforeEntitlementId`) |
| `GET` | `/income/entitlements/:entitlementId` | Single income entitlement detail (`overdueAsOf`) |
| `POST` | `/income/entitlements` | Create expected monthly entitlement (`Idempotency-Key` required; creates audit transaction with ZERO ledger movement) |
| `POST` | `/income/entitlements/:entitlementId/revisions` | Revise expected monthly entitlement (`Idempotency-Key`, `expectedRevisionNo` required) |
| `POST` | `/income/entitlements/:entitlementId/void` | Void expected monthly entitlement (`Idempotency-Key`, `expectedRevisionNo` required; blocked if active settlements exist) |
| `GET` | `/income/receipts` | Keyset-paginated list of realized income receipts (`sourceId`, `from`, `to`, `includeVoided`, `limit`, `beforeReceivedAt`, `beforeIncomeReceiptId`) |
| `GET` | `/income/receipts/:incomeReceiptId` | Single realized income receipt detail |
| `POST` | `/income/receipts` | Create realized cash receipt (`Idempotency-Key` required; posts atomic double-entry journal effect) |
| `POST` | `/income/receipts/:incomeReceiptId/revisions` | Revise realized cash receipt (`Idempotency-Key`, `expectedRevisionNo` required; reverses old journal and posts corrected journal atomically) |
| `POST` | `/income/receipts/:incomeReceiptId/void` | Void realized cash receipt (`Idempotency-Key`, `expectedRevisionNo` required; reverses journal effect; blocked if active settlements exist) |
| `GET` | `/income/receipts/:incomeReceiptId/settlement` | Get receipt settlement breakdown and allocations |
| `POST` | `/income/receipts/:incomeReceiptId/settlement` | Create receipt-to-entitlement settlement attribution (`Idempotency-Key` required; ZERO ledger movement) |
| `POST` | `/income/receipts/:incomeReceiptId/settlement/revisions` | Revise settlement attribution / clear with `allocations: []` (`Idempotency-Key`, `expectedRevisionNo` required) |
| `GET` | `/income/reference` | Calculate baseline monthly reference income (`asOf=YYYY-MM-DD`; NOT realized cash) |

---

## 5. Budget V2 Request/Response Conventions

### 5.1 GET /budget-v2/checkpoints

**Query parameters:**

| Parameter | Type | Default | Max | Description |
|-----------|------|---------|-----|-------------|
| `limit` | integer string | 50 | 100 | Number of checkpoints to return. Absent = domain default (50). |

**Response shape** (status `200`):

```json
{
  "apiVersion": "budget-v2-v1",
  "limit": 50,
  "sharedMaxCheckpointAt": false,
  "checkpoints": [
    {
      "checkpointAt": "2026-09-10T00:00:00.000Z",
      "paymentEventId": "22222222-2222-4222-8222-222222222222",
      "...": "..."
    }
  ]
}
```

**`sharedMaxCheckpointAt` semantics:**
`true` when two or more of the authenticated user's **persisted** checkpoints share the same
maximum `checkpointAt` instant, computed over the **full** persisted history regardless of
the `limit` parameter. The frontend must not silently designate a single row as uniquely
"latest" when this is `true`.

### 5.2 POST feedback body

**Request headers required:**

```
Content-Type: application/json
Origin: <WEBAUTHN_ORIGIN>
Idempotency-Key: <1–128 character string, no leading/trailing whitespace>
Cookie: __Host-gg_session=<token>
```

**Create feedback body** (all keys required unless noted):

```json
{
  "expectedRecommendationFingerprint": "<64 lowercase hex chars>",
  "decision": "ACCEPT | MODIFY | IGNORE",
  "occurredAt": "2026-09-10T12:34:56.789Z",
  "modification": null | { "...": "..." }
}
```

**Update feedback (revision) body:**

```json
{
  "expectedRevisionNo": 1,
  "decision": "ACCEPT | MODIFY | IGNORE",
  "occurredAt": "2026-09-10T12:34:56.789Z",
  "modification": null | { "...": "..." }
}
```

**Closed body rule:** Extra keys in any POST body are rejected with `400 BUDGET_INVALID_INPUT`.
The frontend must send **only** the documented keys.

### 5.3 `occurredAt` — Canonical UTC Instant

All timestamps exchanged between frontend and backend must use the exact format:

```
YYYY-MM-DDTHH:mm:ss.sssZ
```

- Millisecond precision is **mandatory** (`.sssZ` suffix).
- The `Z` timezone designator is **mandatory**. No offsets (`+03:00`) accepted.
- The separator between date and time must be `T` (not a space).
- The value must round-trip through `new Date(value).toISOString() === value`.
- The frontend must supply the `occurredAt` from its own clock; the backend never
  substitutes the server clock for a client-supplied timestamp.
- **Exception — credit-card purchase and split cancellation (VOID).** For
  `POST .../purchases/:id/void`, `.../purchases/:id/shared-void` and
  `.../purchases/:id/split/void`, `occurredAt` is optional. When it is omitted,
  the backend stamps the cancellation with its own trusted clock on the first
  call; a retry under the same `Idempotency-Key` replays the stored time and never
  creates a new one. The frontend omits it. When it is supplied, it must not be
  earlier than the revision it cancels (equal is allowed) and must not be later
  than the server clock (no tolerance). A delayed recording with a past time that
  satisfies both rules is accepted. Known consequence: a purchase or split whose latest revision carries a
  time later than the server clock (for example a device clock that runs fast on
  CREATE or UPDATE) cannot be cancelled until the server clock reaches that time;
  the owner has not approved a tolerance or a future cap on CREATE/UPDATE. A violation returns `409`
  `CREDIT_CARD_VOID_TIME_INVALID` and writes nothing. A replay of an already
  accepted request is never re-checked against the clock.

### 5.4 Checkpoint Semantics

Checkpoint read models may carry one of these temporal markers:

| Value | Meaning |
|-------|---------|
| `FROZEN_AT_CHECKPOINT` | Data reflects the state at the time the checkpoint was taken; does not change after persistence |
| `AS_OF_CHECKPOINT` | Computed from data as of the checkpoint instant; stable |
| `CURRENT` | Live data that may differ from the checkpoint |

The frontend must use `checkpointAt` for display and sorting, never assume ordering from
array position alone.

### 5.5 Error Envelope

All error responses (4xx and 5xx) use this envelope:

```json
{
  "error": {
    "code": "BUDGET_INVALID_INPUT",
    "message": "Invalid request"
  }
}
```

**Stable error codes (may be depended on by the frontend):**

| Code | Status | Description |
|------|--------|-------------|
| `BUDGET_INVALID_INPUT` | 400 | Malformed request: missing field, wrong type, extra key, or format violation |
| `BUDGET_CHECKPOINT_NOT_FOUND` | 404 | Referenced checkpoint does not exist or is not owned by this user |
| `BUDGET_RECOMMENDATION_NOT_FOUND` | 404 | Referenced recommendation does not exist |
| `BUDGET_RECOMMENDATION_NOT_ACTIVE` | 409 | Recommendation is no longer active |
| `BUDGET_RECOMMENDATION_STALE` | 409 | `expectedRecommendationFingerprint` does not match current state |
| `BUDGET_IDEMPOTENCY_CONFLICT` | 409 | `Idempotency-Key` was already used with a different request body |
| `BUDGET_REVISION_CONFLICT` | 409 | `expectedRevisionNo` does not match current revision |
| `INVALID_ORIGIN` | 403 | Missing or wrong `Origin` header on a mutating request |
| `UNAUTHENTICATED` | 401 | No valid session cookie |
| `NOT_FOUND` | 404 | Route does not exist |
| `INTERNAL_ERROR` | 500 | Unexpected server error |

### 5.6 Transactions & Ledger Read Conventions (Checkpoint 7B.1-R1)

#### 5.6.1 GET /transactions

**Query parameters:**
- `limit`: integer string, 1–100 (default: 50)
- `status`: optional string, `ACTIVE` | `VOIDED`
- `kind`: optional canonical kind format (`/^[A-Z][A-Z0-9_]{0,63}$/`)
- `beforeOccurredAt`: optional canonical UTC instant string (`YYYY-MM-DDTHH:mm:ss.sssZ`)
- `beforeTransactionId`: optional UUID string (must be supplied if `beforeOccurredAt` is supplied, and vice versa)

**Response shape** (`200 OK`):
```json
{
  "transactions": [
    {
      "transactionId": "uuid",
      "kind": "EXPENSE",
      "status": "ACTIVE",
      "revisionNo": 1,
      "occurredAt": "2026-09-10T12:00:00.000Z",
      "payload": { "merchant": "Market" },
      "createdAt": "2026-09-10T12:00:00.000Z",
      "latestRevisionCreatedAt": "2026-09-10T12:00:00.000Z"
    }
  ],
  "nextCursor": {
    "beforeOccurredAt": "2026-09-10T12:00:00.000Z",
    "beforeTransactionId": "uuid"
  }
}
```
*Note: `nextCursor` is `null` when no further page exists. Sorting is `occurredAt DESC, transactionId DESC`.*

#### 5.6.2 GET /transactions/:transactionId
Returns `200 OK` with the single current effective transaction object, or `404 TRANSACTION_NOT_FOUND` if not found / owned by another user.

#### 5.6.3 GET /transactions/:transactionId/revisions
- `limit`: integer string, 1–100 (default: 50)
- `beforeRevisionNo`: optional integer `>= 1`
Returns `200 OK` with `{ "transactionId": "uuid", "revisions": [...], "nextCursor": { "beforeRevisionNo": number } | null }`.

#### 5.6.4 Direct Manual Mutations (POST /transactions, POST /transactions/:id/revisions, POST /transactions/:id/void)
- **Status:** `NOT IMPLEMENTED / NOT YET EXPOSED` (Returns `404 NOT_FOUND`).
- Specialized domains retain mutation authority.

#### 5.6.5 GET /ledger/accounts
- Query parameters:
  - `includeArchived` (optional): strict boolean `"true"` | `"false"` (default: `"false"`)
  - `asOf` (optional): UTC ISO instant (`YYYY-MM-DDTHH:mm:ss.sssZ`)
  - `limit` (optional): integer `1..100` (default: 50)
  - `after` (optional): opaque base64url keyset cursor
- Response (`200 OK`):
  ```json
  {
    "accounts": [
      {
        "accountId": "uuid",
        "code": "USR_CASH",
        "name": "Main Cash Wallet",
        "accountType": "ASSET",
        "normalBalance": "DEBIT",
        "currency": "TRY",
        "balance": "150.75",
        "archived": false
      }
    ],
    "limit": 50,
    "hasMore": false,
    "nextCursor": null
  }
  ```

#### 5.6.6 GET /ledger/accounts/:accountId/balance
- Query parameters: `asOf` (optional UTC ISO instant)
- Response (`200 OK`): `{ "accountId": "uuid", "currency": "TRY", "normalBalance": "DEBIT|CREDIT", "balance": "150.75", "asOf": "2026-09-10T12:00:00.000Z" }`

#### 5.6.7 POST /ledger/accounts (Checkpoint 7B.2-R1)
- **Purpose:** Safe product-level ledger account definition creation. Required for fresh users to provision accounts needed by Income (or other product surfaces) without direct DB or internal service intervention.
- **Allowed Account Types:** Strictly `"ASSET"` | `"INCOME"`. (`"LIABILITY"`, `"EQUITY"`, `"EXPENSE"` are rejected at this boundary).
- **Derived Domain Values:**
  - `normalBalance`: Derived by domain as `DEBIT` for `ASSET`, `CREDIT` for `INCOME`.
  - `currency`: Derived from authenticated user's base currency (`users.currency`).
- **Namespace Protection:**
  - Client provides alias `code` (1..60 characters, alphanumeric/underscore).
  - Server prepends `USR_` prefix, guaranteeing stored code is `USR_<ALIAS>` (5..64 characters, satisfying `^[A-Z][A-Z0-9_]{1,63}$`) and strictly disjoint from system namespaces (`SYS_*`, `CC_*`, `PRCV_*`, `PPAY_*`).
- **Body (Strictly Closed):**
  ```json
  {
    "code": "CASH",
    "name": "Main Cash Wallet",
    "accountType": "ASSET"
  }
  ```
  Reject `userId`, `currency`, `normalBalance`, `balance`, `openingBalance`, `amount`, `debit`, `credit`, `journal`, etc.
- **Natural-Key Replay Contract:**
  - First create -> `idempotentReplay: false`.
  - Exact retry (same normalized code, name, accountType) -> `idempotentReplay: true`, resolves existing account.
  - Same code with changed definition (name or accountType) -> `409 LEDGER_ACCOUNT_CODE_CONFLICT`.
- **Zero Financial Effect:**
  - Changes ONLY ledger account metadata. Creates ZERO canonical transactions, transaction revisions, journal entries, or journal lines. Initial account balance is `"0.00"`.
- **Response (`200 OK`):**
  ```json
  {
    "accountId": "44444444-4444-4444-8444-444444444444",
    "code": "USR_CASH",
    "name": "Main Cash Wallet",
    "accountType": "ASSET",
    "normalBalance": "DEBIT",
    "currency": "TRY",
    "archived": false,
    "idempotentReplay": false
  }
  ```
- **Fresh-User Income Setup Sequence:**
  1. `POST /ledger/accounts` with `{ "code": "CASH", "name": "Cash Wallet", "accountType": "ASSET" }` -> returns `accountId` (`ASSET`/`DEBIT`).
  2. `POST /ledger/accounts` with `{ "code": "SALARY", "name": "Salary Income", "accountType": "INCOME" }` -> returns `accountId` (`INCOME`/`CREDIT`).
  3. `POST /income/sources` referencing `incomeLedgerAccountId` from step 2.
  4. `POST /income/receipts` referencing `destinationAccountId` from step 1.
- **Account Archive Status:** `ACCOUNT ARCHIVE — NOT YET EXPOSED`. Active Income Source references and cross-domain dependencies require comprehensive reference validation before exposing an archive HTTP endpoint.

### 5.7 Income Product Surface (Checkpoint 7B.2)

All routes require session authentication (`__Host-gg_session` cookie) with user identity strictly bound to `c.get("auth").userId`. Mutating POST endpoints require `Origin: <WEBAUTHN_ORIGIN>` and closed bodies.

#### 5.7.1 Income Sources
- **`GET /income/sources`**: Keyset pagination with `limit` (default 50, max 100), `includeArchived` (strict `"true"` | `"false"`), `beforeCreatedAt` (ISO UTC instant), and `beforeSourceId` (UUID). Ordered `createdAt DESC, id DESC`.
- **`GET /income/sources/:sourceId`**: Single source detail. Returns 404 for missing or other user's source.
- **`POST /income/sources`**: Create income source with **natural-key replay** against `(userId, normalized code)`.
  - Body (closed): `{ code, name, nature ("REGULAR"|"EXTRA"|"SUPPORT"), referenceMethod ("FIXED_MONTHLY"|"SEASONAL_ANNUALIZED"|"ROLLING_MEDIAN"|"EXCLUDED"), expectedMonthlyAmount?, seasonalMonthsPerYear?, rollingMedianMonths?, incomeLedgerAccountId, activeFrom ("YYYY-MM-DD"), activeUntil? }`
  - Replay semantics: First valid create -> `idempotentReplay: false`. Exact retry with identical definition -> `idempotentReplay: true`. Different definition with same code -> `409 INCOME_SOURCE_CODE_CONFLICT`.
  - Account validation: `incomeLedgerAccountId` must belong to the user, have `accountType: "INCOME"`, `normalBalance: "CREDIT"`, matching currency, and unarchived.
- **`POST /income/sources/:sourceId/archive`**: State-idempotent archive. Repeated calls return the archived source safely.

#### 5.7.2 Income Entitlements
- **`GET /income/entitlements`**: Keyset pagination with `limit` (default 50, max 100), `sourceId`, `periodMonthFrom`, `periodMonthUntil`, `overdueAsOf` (`YYYY-MM-DD`), `beforePeriodMonth`, `beforeEntitlementId`. Ordered `periodMonth DESC, id DESC`.
- **`GET /income/entitlements/:entitlementId`**: Single entitlement detail with optional `overdueAsOf=YYYY-MM-DD`.
- **`POST /income/entitlements`**: Create monthly entitlement.
  - Header: `Idempotency-Key` (required).
  - Body: `{ sourceId, periodMonth ("YYYY-MM-01"), amount, expectedReceiptOn? ("YYYY-MM-DD"), note? }`
  - Zero ledger movement: creates canonical audit transaction only (NO journal entry, NO ledger movement).
- **`POST /income/entitlements/:entitlementId/revisions`**: Revise entitlement.
  - Header: `Idempotency-Key`.
  - Body: `{ expectedRevisionNo, amount, expectedReceiptOn?, note?, reasonNote? }`
- **`POST /income/entitlements/:entitlementId/void`**: Void entitlement.
  - Header: `Idempotency-Key`.
  - Body: `{ expectedRevisionNo, reasonNote? }`
  - Blocked with `409 INCOME_SETTLEMENT_CONFLICT` if active settlement allocations exist.

#### 5.7.3 Realized Income Receipts
- **`GET /income/receipts`**: Keyset pagination with `limit` (default 50, max 100), `sourceId`, `from`, `to` (UTC ISO instants), `includeVoided` (strict `"true"` | `"false"`), `beforeReceivedAt`, `beforeIncomeReceiptId`. Ordered `receivedAt DESC, id DESC`.
- **`GET /income/receipts/:incomeReceiptId`**: Single realized receipt detail.
- **`POST /income/receipts`**: Authoritative cash entry.
  - Header: `Idempotency-Key`.
  - Body: `{ sourceId, receivedAt (UTC ISO instant), amount, destinationAccountId, note? }`
  - Accounting effect: Atomically creates canonical transaction + posts DEBIT `destinationAccountId` (ASSET) and CREDIT `source.incomeLedgerAccountId` (INCOME).
- **`POST /income/receipts/:incomeReceiptId/revisions`**: Revise realized receipt.
  - Header: `Idempotency-Key`.
  - Body: `{ expectedRevisionNo, receivedAt, amount, destinationAccountId, note?, reasonNote? }`
  - Atomically reverses old journal entry and posts corrected journal entry.
- **`POST /income/receipts/:incomeReceiptId/void`**: Void realized receipt.
  - Header: `Idempotency-Key`.
  - Body: `{ expectedRevisionNo, reasonNote? }`
  - Reverses active journal entry. Blocked with `409 INCOME_SETTLEMENT_CONFLICT` if active settlement allocations exist.

#### 5.7.4 Receipt-to-Entitlement Settlements
- **`GET /income/receipts/:incomeReceiptId/settlement`**: Returns `{ incomeReceiptId, receiptAmount, allocatedAmount, unallocatedAmount, revisionNo, allocations: [ { entitlementId, periodMonth, entitlementAmount, allocatedAmount, entitlementOutstandingAfterAllReceipts } ] }`.
- **`POST /income/receipts/:incomeReceiptId/settlement`**: Create settlement attribution.
  - Header: `Idempotency-Key`.
  - Body: `{ allocations: [ { entitlementId, amount } ], note? }`
  - Enforces receipt cap, per-entitlement caps, and source compatibility. Zero ledger movement.
- **`POST /income/receipts/:incomeReceiptId/settlement/revisions`**: Revise settlement attribution.
  - Header: `Idempotency-Key`.
  - Body: `{ expectedRevisionNo, allocations: [ { entitlementId, amount } ], note?, reasonNote? }`
  - Passing `allocations: []` clears allocations, which allows subsequent voiding of the receipt or entitlement.

#### 5.7.5 Monthly Reference Income
- **`GET /income/reference?asOf=YYYY-MM-DD`**: Calculates baseline reference income.
  - Response: `{ asOf, currency, total, sources: [ { sourceId, code, name, nature, referenceMethod, referenceAmount } ] }`
  - Reference income is a baseline calculation and is NOT realized income or cash received.

**Income Error Codes:**
| Code | Status | Description |
|------|--------|-------------|
| `INCOME_INVALID_INPUT` | 400 | Malformed parameter, invalid format, or closed-body rejection |
| `INCOME_SOURCE_NOT_FOUND` | 404 | Income source not found or owned by another user |
| `INCOME_ENTITLEMENT_NOT_FOUND` | 404 | Income entitlement not found or owned by another user |
| `INCOME_RECEIPT_NOT_FOUND` | 404 | Income receipt not found or owned by another user |
| `INCOME_SETTLEMENT_NOT_FOUND` | 404 | Income settlement batch not found |
| `INCOME_SOURCE_CODE_CONFLICT` | 409 | Income source code exists with different definition |
| `INCOME_SOURCE_ARCHIVED` | 409 | Mutation rejected because income source is archived |
| `INCOME_IDEMPOTENCY_CONFLICT` | 409 | Replay with different payload on same idempotency key |
| `INCOME_ENTITLEMENT_PERIOD_CONFLICT` | 409 | Entitlement already exists for same source and periodMonth |
| `INCOME_ENTITLEMENT_REVISION_CONFLICT`| 409 | Stale expectedRevisionNo on entitlement revision/void |
| `INCOME_ENTITLEMENT_ALREADY_VOIDED` | 409 | Cannot mutate an already voided entitlement |
| `INCOME_RECEIPT_REVISION_CONFLICT` | 409 | Stale expectedRevisionNo on receipt revision/void |
| `INCOME_RECEIPT_ALREADY_VOIDED` | 409 | Cannot mutate an already voided receipt |
| `INCOME_SETTLEMENT_CONFLICT` | 409 | Settlement cap exceeded or active settlement blocks void |
| `INCOME_SETTLEMENT_ALREADY_EXISTS` | 409 | Settlement batch exists; use revision endpoint |
| `INCOME_SETTLEMENT_REVISION_CONFLICT` | 409 | Stale expectedRevisionNo on settlement revision |
| `INCOME_LEDGER_ACCOUNT_INVALID` | 400 | Account does not exist, not owned, or wrong type/currency |

### 5.8 Credit Cards Product Surface (Checkpoint 7B.3)

All routes require session authentication (`__Host-gg_session` cookie) with user identity strictly bound to `c.get("auth").userId`. Mutating POST endpoints require `Origin: <WEBAUTHN_ORIGIN>` and closed bodies.

#### 5.8.1 Credit Cards
- **`GET /credit-cards`**: Bounded list of user's credit cards. Query parameters: `status` (`"ACTIVE"` | `"ARCHIVED"`), `limit` (default 50, max 100), `after` (opaque stateless keyset cursor). Ordered `createdAt ASC, id ASC`.
  - Response: `{ cards: [ { cardId, userId, code, status, revisionNo, displayName, issuer, statementDay, dueDay, creditLimit, lastFour, note, createdAt, liabilityAccountId, liveLiabilityBalance } ], limit, hasMore, nextCursor }`.
- **`GET /credit-cards/:id`**: Single card record. Returns 404 for missing or another user's card.
- **`POST /credit-cards`**: Create a new credit card.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ code, displayName (max 120), issuer (max 120), statementDay (1..31), dueDay (1..31), creditLimit, lastFour? (4 digits), note? (max 500), occurredAt }`
  - Automatically provisions ledger links and credit card system accounts.
- **`POST /credit-cards/:id`**: Update credit card with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, displayName (max 120), issuer (max 120), statementDay, dueDay, creditLimit, lastFour?, note? (max 500), changeReason? (max 500), occurredAt }`
- **`POST /credit-cards/:id/archive`**: Archive credit card.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, changeReason?, occurredAt }`

#### 5.8.2 Statements
- **`GET /credit-cards/:cardId/statements`**: List statements for a card. Query parameters: `status` (`"OPEN"` | `"PAID"` | `"VOID"`), `cycleMonth` (`YYYY-MM`), `limit` (default 50, max 100), `after` (opaque stateless keyset cursor). Ordered `cycleYear DESC, cycleMonth DESC, id ASC`.
  - Response: `{ statements: [ { statementId, cardId, userId, cycleYear, cycleMonth, status, revisionNo, statementAmount, statementDate, dueDate, reservePlacement, reserveAmount, reserveSatisfied, note } ], limit, hasMore, nextCursor }`.
- **`GET /credit-cards/:cardId/statements/:id`**: Single statement record. Returns 404 if not found or card/user mismatch.
- **`POST /credit-cards/:cardId/statements`**: Create monthly statement.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ midasAccountId, cycleMonth ("YYYY-MM"), statementAmount, reservePlacement ("MIDAS_FUND"|"OUTSIDE_MIDAS"), note?, occurredAt }`
- **`POST /credit-cards/:cardId/statements/:id`**: Update open statement with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, statementAmount, reservePlacement, note?, reasonNote?, occurredAt }`
- **`POST /credit-cards/:cardId/statements/:id/void`**: Void open statement.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, reasonNote?, occurredAt }`

#### 5.8.3 Statement Payment & Reopen (Economic Lifecycle)
- **`POST /credit-cards/:cardId/statements/:id/pay`**: Execute statement payment.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, paymentAmount?, paymentMethod?, paymentAssetAccountId?, outsidePaymentAssetAccountId?, occurredAt }`
  - Posts journal entry (DR Credit Card Liability, CR Payment Asset Account), transitions statement to `PAID`, records payment event, and enqueues Budget V2 checkpoint request.
- **`POST /credit-cards/:cardId/statements/:id/reopen`**: Reopen statement payment (reversal).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, reasonNote?, occurredAt }`
  - Posts reversal journal entry, transitions statement back to `OPEN`, records reversal event.

#### 5.8.4 Payment-Readiness & Reconciliation
- **`GET /credit-cards/:cardId/statements/:id/readiness`**: Pure read-only payment-readiness calculation.
  - Returns `{ readiness: { statementId, cardId, statementAmount, cardLiabilityBalance, reservePlacement ("MIDAS_FUND"|"OUTSIDE_MIDAS"), reserveAmount, liabilityCoverage ("READY"|"SHORTFALL"), liabilityAfterPayment } }`.
- **`GET /credit-cards/:cardId/statements/:id/reconciliation`**: Stored component decomposition. Optional `?asOf=` timestamp query.
  - Returns `{ reconciliation: { statementId, status, revisionNo, statementRevisionId, reconciledStatementAmount, staleReason, components, personalAmount, externalAmountsByPerson } }`.
- **`GET /credit-cards/:cardId/statements/:id/reconciliation/draft`**: Read only. The ids a new reconciliation must name.
  - Returns `{ draft: { statementRevisionId, statementAmount, purchases: [{ eventId, purchaseDate, amount, merchant, remainingAmount, split: { splitRevisionId, userShareAmount, userRemainingAmount, participants: [{ personId, displayName, shareAmount, remainingAmount }] } | null, usedInStatements }], nextCursor } }`. Posted purchases of the card; it assigns none to the statement. `remainingAmount` and `userRemainingAmount` are what the current lines of the user's OTHER statements leave free (never negative; an owner's value never exceeds the purchase's). They are advisory: the reconcile write checks again.
  - Purchases are listed newest first, at most 100 per response. Pass `nextCursor` back as `?after=` for older ones; `null` means there are none.
- **`POST /credit-cards/:cardId/statements/:id/reconcile`**: Persist explicit statement reconciliation mutation.
  - Refused with `CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED` when the lines of all current statements for one purchase would exceed the purchase, or one owner's lines their share. Records whose lines for a purchase together exceed it (after a purchase edit) read as `STALE`.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ statementRevisionId, components: [ { componentNo, componentType ("PURCHASE"|"ADJUSTMENT"), amount, ownership ("PERSONAL"|"EXTERNAL_PERSON"), personId?, purchaseEventId?, purchaseSplitRevisionId?, adjustmentKind?, note? } ], expectedRevisionNo?, occurredAt? }`
- **`POST /credit-cards/:cardId/statements/:id/reconcile/void`**: Void statement reconciliation.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, occurredAt? }`

#### 5.8.5 Unshared Purchases (Product Lifecycle)
- **`GET /credit-cards/:cardId/purchases`**: List unshared purchases for a card (excludes opening balance events). Query parameters: `purchaseCategory` (aliases `budgetCategory` and `category` supported; supplying more than one category alias in the same request returns `400 CREDIT_CARD_INVALID_INPUT`), `status` (`"POSTED"` | `"VOID"`), `purchaseDateFrom` / `fromDate` (`YYYY-MM-DD`), `purchaseDateUntil` / `toDate` (`YYYY-MM-DD`), `limit` (default 50, max 100), `after` (opaque stateless keyset cursor). Ordered `purchaseDate DESC, occurredAt DESC, id ASC`.
  - Response: `{ purchases: [ { eventId, cardId, userId, eventType ("PURCHASE"), status ("POSTED"|"VOID"), revisionNo, amount, personalExpenseAmount, externalReceivableAmount, split, purchaseDate, purchaseCategory, shortTermGoalId, merchant, description, installmentCount, canonicalTransactionId, canonicalRevisionId, journalEntryId, occurredAt, createdAt } ], limit, hasMore, nextCursor }`.
- **`GET /credit-cards/:cardId/purchases/:id`**: Single purchase record. Returns only eventType `PURCHASE`. If the event ID corresponds to an opening balance or non-purchase event, returns `404 CREDIT_CARD_PURCHASE_NOT_FOUND` without leaking event type (opening balances are isolated under `/credit-cards/:cardId/opening-balance`).
- **`POST /credit-cards/:cardId/purchases`**: Record an unshared purchase.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ amount, purchaseCategory ("MANDATORY_EXPENSE"|"DISCRETIONARY_SPEND"|"SHORT_TERM_PURCHASE"|"UNCLASSIFIED"), shortTermGoalId?, merchant?, description?, installmentCount? (1..60), occurredAt }`
- **`POST /credit-cards/:cardId/purchases/:id`** & **`POST /credit-cards/:cardId/purchases/:id/revisions`**: Update unshared purchase with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, amount, purchaseCategory, shortTermGoalId?, merchant?, description?, installmentCount? (1..60), reasonNote?, occurredAt }`
  - Preflight checks require eventType `PURCHASE`; returns `404 CREDIT_CARD_PURCHASE_NOT_FOUND` if the target event is not a purchase.
- **`POST /credit-cards/:cardId/purchases/:id/void`**: Void unshared purchase.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, reasonNote?, occurredAt }`
  - Preflight checks require eventType `PURCHASE`; returns `404 CREDIT_CARD_PURCHASE_NOT_FOUND` if the target event is not a purchase.

#### 5.8.7 Shared Purchases & Split Management (Checkpoint 7B.4-R1)
- **`POST /credit-cards/:cardId/purchases/shared`**: Atomically create a purchase and its initial participant split.
  - Header: `Idempotency-Key` (required; server derives child purchase & split keys deterministically using SHA-256 digest derivation `CC_SHARED_PURCHASE_<sha256hex>` and `CC_SHARED_SPLIT_<sha256hex>`).
  - Body (closed):
    ```json
    {
      "amount": "1000.00",
      "purchaseCategory": "DISCRETIONARY_SPEND",
      "shortTermGoalId": "optional-uuid",
      "merchant": "optional merchant",
      "description": "optional description",
      "installmentCount": 1,
      "occurredAt": "2026-09-10T12:00:00.000Z",
      "splitMethod": "EQUAL",
      "userWeight": 1,
      "participants": [
        {
          "personId": "uuid-person-1",
          "shareAmount": "500.00",
          "weight": 1,
          "dueDate": "2026-10-01",
          "description": "optional note"
        }
      ]
    }
    ```
  - Response: `{ purchase: PurchaseMutationResult, split: CreditCardPurchaseSplitProductDto, idempotentReplay: boolean }`
- **`GET /credit-cards/:cardId/purchases/:id/split`**: Read active split product DTO. Returns `404 CREDIT_CARD_SPLIT_NOT_FOUND` if no active split exists.
- **`POST /credit-cards/:cardId/purchases/:id/split`**: Attach a new split to an existing unshared credit card purchase.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ splitMethod, userWeight?, participants: ParticipantInput[], occurredAt? }`
- **`POST /credit-cards/:cardId/purchases/:id/split/revisions`**: Revise split participant allocation (OCC).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, splitMethod, userWeight?, participants: ParticipantInput[], occurredAt? }`
- **`POST /credit-cards/:cardId/purchases/:id/split/void`**: Void split allocation (OCC).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, occurredAt? }`
- **`POST /credit-cards/:cardId/purchases/:id/shared-revisions`**: Coordinated atomic revision of both purchase details and split allocations.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedPurchaseRevisionNo, expectedSplitRevisionNo, amount, purchaseCategory, shortTermGoalId?, merchant?, description?, installmentCount?, reasonNote?, occurredAt, splitMethod, userWeight?, participants: ParticipantInput[] }`
- **`POST /credit-cards/:cardId/purchases/:id/shared-void`**: Coordinated atomic void of both purchase and active split.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedPurchaseRevisionNo, expectedSplitRevisionNo, reasonNote?, occurredAt }`

**Split Product DTO (`CreditCardPurchaseSplitProductDto`):**
```json
{
  "splitId": "uuid",
  "purchaseEventId": "uuid",
  "status": "ACTIVE",
  "revisionNo": 1,
  "method": "EQUAL",
  "grossAmount": "1000.00",
  "userShareAmount": "500.00",
  "externalShareAmount": "500.00",
  "userWeight": 1,
  "occurredAt": "2026-09-10T12:00:00.000Z",
  "participants": [
    {
      "personId": "uuid",
      "displayName": "Alice",
      "relationship": "FAMILY",
      "shareAmount": "500.00",
      "settledAmount": "0.00",
      "remainingAmount": "500.00",
      "weight": 1,
      "dueDate": "2026-10-01",
      "description": "Dinner share",
      "obligationId": "uuid"
    }
  ]
}
```
*Note: Internal fields `userId`, `canonicalTransactionId`, `canonicalRevisionId`, `revisionFingerprint`, and internal seal/item IDs are stripped from all public split responses.*

#### 5.8.8 Opening Balance (Direct Setup / Onboarding Lifecycle)
- **`GET /credit-cards/:cardId/opening-balance`**: Returns the card's opening balance liability event, or `{ openingBalance: null }` if not set.
- **`POST /credit-cards/:cardId/opening-balance`**: Record initial credit card opening balance debt at onboarding/import time.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ amount, description?, occurredAt }`
- **`POST /credit-cards/:cardId/opening-balance/:id`** & **`POST /credit-cards/:cardId/opening-balance/:id/revisions`**: Update opening balance with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, amount, description?, reasonNote?, occurredAt }`
- **`POST /credit-cards/:cardId/opening-balance/:id/void`**: Void opening balance.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, reasonNote?, occurredAt }`

**Credit Card Error Codes:**
| Code | Status | Description |
|------|--------|-------------|
| `CREDIT_CARD_INVALID_INPUT` | 400 | Malformed parameter, invalid format, or closed-body rejection |
| `CREDIT_CARD_LEDGER_ACCOUNT_INVALID` | 400 | Invalid ledger account for credit card |
| `CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED` | 400 | Statement reconciliation is not balanced |
| `CREDIT_CARD_NOT_FOUND` | 404 | Credit card not found or owned by another user |
| `CREDIT_CARD_STATEMENT_NOT_FOUND` | 404 | Statement not found or card/user mismatch |
| `CREDIT_CARD_PURCHASE_NOT_FOUND` | 404 | Purchase event not found or card/user mismatch |
| `CREDIT_CARD_PAYMENT_NOT_FOUND` | 404 | Credit card statement payment not found |
| `CREDIT_CARD_LEDGER_LINK_NOT_FOUND` | 404 | Credit card ledger link not found |
| `CREDIT_CARD_SYSTEM_ACCOUNT_NOT_FOUND` | 404 | Credit card system account not found |
| `CREDIT_CARD_SPLIT_NOT_FOUND` | 404 | Credit card split not found |
| `CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_FOUND` | 404 | Statement reconciliation not found |
| `CREDIT_CARD_NOT_ACTIVE` | 409 | Credit card is not active |
| `CREDIT_CARD_CONFLICT` | 409 | Credit card code conflict |
| `CREDIT_CARD_REVISION_CONFLICT` | 409 | Credit card revision is stale |
| `CREDIT_CARD_STATEMENT_PERIOD_CONFLICT` | 409 | Credit card statement period conflict |
| `CREDIT_CARD_STATEMENT_NOT_OPEN` | 409 | Credit card statement is not open |
| `CREDIT_CARD_STATEMENT_REVISION_CONFLICT` | 409 | Credit card statement revision is stale |
| `CREDIT_CARD_INSUFFICIENT_MIDAS_LIQUIDITY` | 409 | Insufficient Midas liquidity for reserve |
| `CREDIT_CARD_RESERVE_CONFLICT` | 409 | Credit card reserve conflict |
| `CREDIT_CARD_IDEMPOTENCY_CONFLICT` | 409 | Idempotency-Key was already used with a different request |
| `CREDIT_CARD_INVALID_STATE` | 409 | Credit card invalid state transition |
| `CREDIT_CARD_PURCHASE_NOT_ACTIVE` | 409 | Credit card purchase is not active |
| `CREDIT_CARD_VOID_TIME_INVALID` | 409 | Cancellation time is earlier than the record it cancels, or in the future |
| `CREDIT_CARD_OPENING_BALANCE_CONFLICT` | 409 | Credit card opening balance conflict |
| `CREDIT_CARD_LIABILITY_SHORTFALL` | 409 | Credit card liability shortfall |
| `CREDIT_CARD_PAYMENT_CONFLICT` | 409 | Credit card statement payment conflict |
| `CREDIT_CARD_STATEMENT_ALREADY_PAID` | 409 | Credit card statement is already paid |
| `CREDIT_CARD_STATEMENT_NOT_PAID` | 409 | Credit card statement is not paid |
| `CREDIT_CARD_CANNOT_ARCHIVE_WITH_LIABILITY` | 409 | Cannot archive credit card with outstanding liability |
| `CREDIT_CARD_SPLIT_NOT_ACTIVE` | 409 | Credit card split is not active |
| `CREDIT_CARD_SPLIT_REVISION_CONFLICT` | 409 | Credit card split revision is stale |
| `CREDIT_CARD_SPLIT_IDEMPOTENCY_CONFLICT` | 409 | Credit card split idempotency conflict |
| `CREDIT_CARD_SPLIT_CONFLICT` | 409 | Credit card split conflict or active-settlement reduction conflict |
| `CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT` | 409 | Statement reconciliation conflict |
| `CREDIT_CARD_STATEMENT_RECONCILIATION_IDEMPOTENCY_CONFLICT` | 409 | Statement reconciliation idempotency conflict |
| `CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED` | 409 | Statement lines exceed the purchase amount |

---

### 5.9 People + Family (Checkpoint 7B.4 — IMPLEMENTED)

The People + Family domain manages trusted counterparts, interpersonal obligations (receivables & payables), and cash settlements.

#### 5.9.1 Person Lifecycle (5 Routes)
- **`GET /people`**: Bounded keyset-paginated list of people.
  - Query parameters: `status` (`ACTIVE` | `ARCHIVED`), `relationship` (`FAMILY` | `FRIEND` | `COLLEAGUE` | `OTHER`), `limit` (default 50, max 100), `after` (opaque Base64URL cursor).
  - Response: `{ people: PersonProductDto[], hasMore: boolean, nextCursor: string | null }`
- **`GET /people/:id`**: Get single person details. Returns `404 PEOPLE_NOT_FOUND` if nonexistent or owned by another user.
- **`POST /people`**: Create a new person counterpart.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ displayName, relationship, note?, occurredAt }`
  - *Domain Truth Note:* Creating a person is a metadata operation. Dedicated person ledger accounts are lazily provisioned on first financial obligation creation.
- **`POST /people/:id`**: Update person metadata (OCC).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, displayName, relationship, note?, occurredAt }`
- **`POST /people/:id/archive`**: Archive a person counterpart.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, occurredAt }`
  - Returns `409 PEOPLE_PERSON_HAS_OUTSTANDING_BALANCE` if receivable or payable balance is non-zero.

**Person Product DTO (`PersonProductDto`):**
```json
{
  "personId": "uuid",
  "status": "ACTIVE",
  "displayName": "Alice Smith",
  "relationship": "FAMILY",
  "note": "Sister",
  "revisionNo": 1,
  "receivableBalance": "0.00",
  "payableBalance": "0.00"
}
```
*Note: Internal ledger account IDs (`receivableAccountId`, `payableAccountId`) and user IDs are stripped from public responses.*

#### 5.9.2 Obligations Lifecycle (6 Routes)
- **`GET /people/:personId/obligations`**: Bounded keyset-paginated list of obligations for a person.
  - Query parameters: `direction` (`RECEIVABLE` | `PAYABLE`), `status` (`OPEN` | `SETTLED` | `VOID`), `dueDateFrom`, `dueDateUntil`, `limit` (default 50, max 100), `after` (opaque Base64URL cursor).
  - Filtering by status/direction/due dates is evaluated before pagination truncation in SQL.
  - Response: `{ obligations: ObligationProductDto[], hasMore: boolean, nextCursor: string | null }`
- **`GET /people/:personId/obligations/:id`**: Get single obligation details.
- **`POST /people/:personId/obligations/receivable`**: Record a standalone receivable obligation (money lent to person).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ amount, fundingAssetAccountId, dueDate?, description?, occurredAt }`
- **`POST /people/:personId/obligations/payable`**: Record a standalone payable expense obligation (money owed to person).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ amount, budgetCategory, dueDate?, description?, occurredAt }`
- **`POST /people/:personId/obligations/:id`**: Update standalone obligation details with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, amount, fundingAssetAccountId?, budgetCategory?, dueDate?, description?, occurredAt }`
  - *Authority Protection:* Returns `409 PEOPLE_OBLIGATION_SPLIT_MANAGED` if the obligation was created by a credit card purchase split. Split-managed obligations must be revised via split routes.
- **`POST /people/:personId/obligations/:id/void`**: Void a standalone obligation with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo }`
  - Returns `409 PEOPLE_OBLIGATION_SPLIT_MANAGED` if split-managed. Returns `409 PEOPLE_OBLIGATION_SETTLEMENT_CONFLICT` if active settlements exist.

**Obligation Product DTO (`ObligationProductDto`):**
```json
{
  "obligationId": "uuid",
  "personId": "uuid",
  "direction": "RECEIVABLE",
  "status": "OPEN",
  "principalAmount": "500.00",
  "settledAmount": "0.00",
  "remainingAmount": "500.00",
  "dueDate": "2026-10-01",
  "description": "Dinner share",
  "budgetCategory": null,
  "revisionNo": 1,
  "isSplitManaged": false,
  "fundingAssetAccountId": "uuid"
}
```
*Note: Canonical IDs (`canonicalTransactionId`, `canonicalRevisionId`) are stripped.*

#### 5.9.3 Settlements Lifecycle (5 Routes)
- **`GET /people/:personId/obligations/:obligationId/settlements`**: Bounded keyset-paginated list of settlements for an obligation.
  - Query parameters: `status` (`ACTIVE` | `VOIDED`), `limit` (default 50, max 100), `after` (opaque Base64URL cursor).
  - Response: `{ settlements: SettlementProductDto[], hasMore: boolean, nextCursor: string | null }`
- **`GET /people/:personId/obligations/:obligationId/settlements/:id`**: Get single settlement details.
- **`POST /people/:personId/obligations/:obligationId/settlements/receivable`**: Settle a receivable obligation (person paying back user).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ cashAmount, destinationAssetAccountId, note?, occurredAt }`
  - *Overpayment behavior:* If `cashAmount > remainingAmount`, the obligation is fully settled (`appliedAmount = remainingAmount`) and the excess amount is routed to unearned income receipt (`overpaymentIncomeReceiptId`).
- **`POST /people/:personId/obligations/:obligationId/settlements/payable`**: Settle a payable obligation (user paying person back).
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ amount, sourceAssetAccountId, note?, occurredAt }`
  - Cannot overpay payable obligations (`409 PEOPLE_OBLIGATION_OVERSETTLEMENT`).
- **`POST /people/:personId/obligations/:obligationId/settlements/:id/void`**: Void a settlement with OCC.
  - Header: `Idempotency-Key` (required).
  - Body (closed): `{ expectedRevisionNo, reason }`
  - Returns `409 PEOPLE_SETTLEMENT_NOT_ACTIVE` if already VOID. Returns `409 PEOPLE_REVISION_CONFLICT` on OCC mismatch.

**Settlement Product DTO (`SettlementProductDto`):**
```json
{
  "settlementId": "uuid",
  "obligationId": "uuid",
  "personId": "uuid",
  "direction": "RECEIVABLE",
  "status": "ACTIVE",
  "cashAmount": "600.00",
  "appliedAmount": "500.00",
  "excessAmount": "100.00",
  "note": "Bank transfer",
  "occurredAt": "2026-09-10T12:00:00.000Z",
  "revisionNo": 1,
  "assetAccountId": "uuid",
  "overpaymentIncomeReceiptId": "uuid"
}
```

**People + Family Error Codes:**
| Code | Status | Description |
|------|--------|-------------|
| `PEOPLE_INVALID_INPUT` | 400 | Malformed UUID, invalid parameters, or closed body violation |
| `PEOPLE_LEDGER_ACCOUNT_INVALID` | 400 | Invalid ledger account for person |
| `PEOPLE_NOT_FOUND` | 404 | Person counterpart not found or owned by another user |
| `PEOPLE_OBLIGATION_NOT_FOUND` | 404 | Obligation not found or person mismatch |
| `PEOPLE_SETTLEMENT_NOT_FOUND` | 404 | Settlement not found or obligation mismatch |
| `PEOPLE_NOT_ACTIVE` | 409 | Person or obligation is not active for this operation |
| `PEOPLE_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict on person revision or settlement revision |
| `PEOPLE_OBLIGATION_NOT_ACTIVE` | 409 | Person obligation is not active |
| `PEOPLE_OBLIGATION_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict on obligation revision |
| `PEOPLE_OBLIGATION_SETTLEMENT_CONFLICT` | 409 | Obligation has active settlements and cannot be voided or reduced |
| `PEOPLE_OBLIGATION_OVERSETTLEMENT` | 409 | Payable settlement amount exceeds remaining balance |
| `PEOPLE_OBLIGATION_SPLIT_MANAGED` | 409 | Cannot directly update/void obligation managed by credit card split |
| `PEOPLE_PERSON_HAS_OUTSTANDING_BALANCE` | 409 | Cannot archive person with active receivable or payable balance |
| `PEOPLE_SETTLEMENT_NOT_ACTIVE` | 409 | Settlement is not active (already VOID) |
| `PEOPLE_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |

### 7B.5 — Rewards (IMPLEMENTED)

The Rewards domain manages user-defined loyalty and point reward wallets (e.g., credit card points, airline miles, hotel points), tracking their lifecycle, point balances, point valuation rates, manual events, economic redemptions, and protection against modifying externally-managed campaign points.

#### 1. Endpoints

```
IMPLEMENTED  GET   /rewards/accounts                           ?status=&limit=&after=
IMPLEMENTED  GET   /rewards/accounts/:id
IMPLEMENTED  POST  /rewards/accounts                           (create anchor & rev 1)
IMPLEMENTED  POST  /rewards/accounts/:id                       (update mutable config)
IMPLEMENTED  POST  /rewards/accounts/:id/archive               (archive wallet with zero balance)

IMPLEMENTED  GET   /rewards/accounts/:accountId/events         ?eventType=&status=&limit=&after=
IMPLEMENTED  GET   /rewards/accounts/:accountId/events/:eventId
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/opening-balance
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/earn
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/expire
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/adjustment-credit
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/adjustment-debit
IMPLEMENTED  POST  /rewards/accounts/:accountId/purchases      (economic redemption)
IMPLEMENTED  POST  /rewards/accounts/:accountId/events/:eventId/void (void manual event)
```

#### 2. Product DTO Shapes

##### `RewardAccountProductDto`
```typescript
interface RewardAccountProductDto {
  rewardAccountId: string;
  code: string;
  status: "ACTIVE" | "ARCHIVED";
  displayName: string;
  provider: string;
  unitName: string;
  creditCardId: string | null;
  defaultConversionRate: string; // 6 decimal digits (e.g. "0.050000")
  balancePoints: string;         // 4 decimal digits (e.g. "5000.0000")
  estimatedCurrentValue: string; // 2 decimal digits (e.g. "250.00")
  revisionNo: number;
  occurredAt: string;            // ISO 8601 UTC timestamp
  createdAt: string;             // ISO 8601 UTC timestamp
}
```

##### `RewardEventProductDto`
```typescript
interface RewardEventProductDto {
  rewardEventId: string;
  rewardAccountId: string;
  revisionNo: number;
  status: "ACTIVE" | "VOID";
  eventType: "OPENING_BALANCE" | "EARN" | "EXPIRE" | "ADJUSTMENT_CREDIT" | "ADJUSTMENT_DEBIT" | "REDEEM_PURCHASE";
  pointAmount: string;           // 4 decimal digits (e.g. "1000.0000")
  signedPointEffect: string;     // Signed 4 decimal digits: positive e.g. "1000.0000", negative e.g. "-500.0000", "0.0000" if VOID (no plus sign prefix)
  conversionRate: string;        // 6 decimal digits (e.g. "0.010000")
  economicAmount: string | null; // 2 decimal digits for REDEEM_PURCHASE (e.g. "10.00"), null for non-economic events
  purchaseCategory: "MANDATORY_EXPENSE" | "DISCRETIONARY_SPEND" | "SHORT_TERM_PURCHASE" | "UNCLASSIFIED" | null;
  shortTermGoalId: string | null;
  merchant: string | null;
  description: string | null;
  reasonNote: string | null;
  sourceType: "MANUAL" | "CAMPAIGN" | "IMPORT";
  occurredAt: string;            // ISO 8601 UTC timestamp
  createdAt: string;             // ISO 8601 UTC timestamp
}
```

#### 3. Error Codes & HTTP Mapping

| Code | HTTP Status | Description |
|---|---|---|
| `REWARD_INVALID_INPUT` | 400 | Malformed UUID, invalid decimal precision, invalid query params, or closed body violation |
| `REWARD_ACCOUNT_NOT_FOUND` | 404 | Reward account does not exist or belongs to another user |
| `REWARD_EVENT_NOT_FOUND` | 404 | Reward event does not exist, belongs to another user, or account mismatch |
| `REWARD_ACCOUNT_NOT_ACTIVE` | 409 | Attempting to record events or mutate an ARCHIVED account |
| `REWARD_ACCOUNT_CONFLICT` | 409 | Duplicate account code or archiving account with non-zero point balance |
| `REWARD_ACCOUNT_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict on account revision (`expectedRevisionNo` mismatch) |
| `REWARD_EVENT_NOT_ACTIVE` | 409 | Event is already in VOID status |
| `REWARD_EVENT_CONFLICT` | 409 | Invalid event operation or conflicting event state |
| `REWARD_EVENT_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict on event revision (`expectedRevisionNo` mismatch) |
| `REWARD_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |
| `REWARD_INSUFFICIENT_POINTS` | 409 | Negative point operation exceeds available account balance |
| `REWARD_EVENT_EXTERNALLY_MANAGED` | 409 | Attempting to manually void an event owned by CAMPAIGN or IMPORT |

---

### 7B.6 — Campaigns

The Campaigns product surface provides bounded, user-scoped read models, lifecycle state machines, authoritative progress computation, manual purchase override management, cross-domain reward crediting with external ownership protection, and candidate review workflows (semantic diff, atomic apply, dismiss).

> **Note on Internal Ingestion:** `POST /campaigns/source-snapshots` and `POST /campaigns/review-candidates` are internal domain operations that are not exposed as public HTTP endpoints. They will be invoked internally by the batch Import workflow in **7B.9**.

#### 1. Endpoint Surface

```
IMPLEMENTED  GET   /campaigns                                  ?status=&visibility=&provider=&creditCardId=&limit=&after=
IMPLEMENTED  GET   /campaigns/:id
IMPLEMENTED  POST  /campaigns                                  (direct manual campaign creation)
IMPLEMENTED  POST  /campaigns/:id/confirm                      (confirm REVIEW_REQUIRED -> ACTIVE)
IMPLEMENTED  POST  /campaigns/:id/amend                        (full replacement term snapshot OCC)
IMPLEMENTED  POST  /campaigns/:id/hide                         (change visibility -> HIDDEN)
IMPLEMENTED  POST  /campaigns/:id/restore                      (change visibility -> VISIBLE)
IMPLEMENTED  POST  /campaigns/:id/end                          (transition lifecycle -> ENDED)
IMPLEMENTED  POST  /campaigns/:id/cancel                       (transition lifecycle -> CANCELLED)

IMPLEMENTED  GET   /campaigns/:id/progress                     (aggregate progress only)
IMPLEMENTED  GET   /campaigns/:id/progress/purchases           ?bucket=QUALIFYING|NEEDS_REVIEW&limit=&after=
IMPLEMENTED  GET   /campaigns/:id/overrides                    (bounded latest manual override view)
IMPLEMENTED  POST  /campaigns/:id/purchases/:purchaseEventId/override (INCLUDE | EXCLUDE | CLEAR)

IMPLEMENTED  GET   /campaigns/:id/reward-credit                (returns active credit DTO or null)
IMPLEMENTED  POST  /campaigns/:id/reward-credit/confirm        (confirm reward credited & create CAMPAIGN Reward event)
IMPLEMENTED  POST  /campaigns/:id/reward-credit/void           (void credit & atomically void linked Reward event)

IMPLEMENTED  GET   /campaigns/review-candidates                ?campaignPeriodId=&status=&limit=&after=
IMPLEMENTED  GET   /campaigns/review-candidates/:id
IMPLEMENTED  GET   /campaigns/review-candidates/:id/diff       (safe semantic diff against current campaign)
IMPLEMENTED  POST  /campaigns/review-candidates/:id/apply      (atomic single-tx: apply candidate + amend campaign)
IMPLEMENTED  POST  /campaigns/review-candidates/:id/dismiss    (dismiss candidate; leaves campaign untouched)

IMPLEMENTED  GET   /campaigns/source-snapshots/:id             (user-scoped source evidence read)
```

#### 2. Product DTO Shapes

##### `CampaignPeriodProductDto`
```typescript
interface CampaignPeriodProductDto {
  campaignPeriodId: string;
  provider: string;
  familyKey: string;
  periodKey: string;
  revisionNo: number;
  operation: "CREATE" | "CONFIRM" | "AMEND" | "HIDE" | "RESTORE" | "END" | "CANCEL";
  lifecycleStatus: "REVIEW_REQUIRED" | "ACTIVE" | "ENDED" | "CANCELLED";
  visibility: "VISIBLE" | "HIDDEN";
  title: string;
  startsOn: string;  // "YYYY-MM-DD"
  endsOn: string;    // "YYYY-MM-DD"
  ruleMode: "TOTAL_SPEND" | "TRANSACTION_COUNT" | "REPEATABLE_SPEND";
  targetSpendAmount: string | null;          // 2 decimals (e.g. "1000.00")
  requiredTransactionCount: number | null;
  minimumTransactionAmount: string | null;  // 2 decimals
  stepSpendAmount: string | null;           // 2 decimals
  rewardPointsPerStep: string | null;       // 4 decimals (e.g. "50.0000")
  maxSteps: number | null;
  rewardKind: "REWARD_POINTS" | "STATEMENT_CREDIT" | "INFORMATIONAL";
  rewardAccountId: string | null;
  expectedRewardPoints: string | null;      // 4 decimals
  merchantScopeMode: "ALL_MERCHANTS" | "MERCHANT_ALIASES" | "MANUAL_REVIEW_REQUIRED";
  requiredCanonicalMerchantNames: string[] | null;
  allowedMccCodes: string[] | null;
  rewardExpiryDate: string | null;          // "YYYY-MM-DD"
  sourceSnapshotId: string | null;
  parserType: string | null;
  parserVersion: string | null;
  parserConfidence: string | null;
  note: string | null;
  cardIds: string[];
  occurredAt: string; // ISO 8601 UTC timestamp
  createdAt: string;  // ISO 8601 UTC timestamp
}
```

##### `CampaignProgressProductDto`
```typescript
interface CampaignProgressProductDto {
  campaignPeriodId: string;
  lifecycleStatus: "REVIEW_REQUIRED" | "ACTIVE" | "ENDED" | "CANCELLED";
  visibility: "VISIBLE" | "HIDDEN";
  startsOn: string;
  endsOn: string;
  ruleMode: "TOTAL_SPEND" | "TRANSACTION_COUNT" | "REPEATABLE_SPEND";
  eligibleSpend: string;             // 2 decimals (e.g. "500.00")
  eligibleTransactionCount: number;
  requiredSpend: string | null;      // 2 decimals
  requiredTransactionCount: number | null;
  stepsEarned: number | null;
  maxSteps: number | null;
  progressNumerator: string;         // e.g. "500.00" or "3"
  progressDenominator: string | null;       // e.g. "1000.00" or "5" or null
  progressPercentage: number | null;        // e.g. 50 or null
  qualificationStatus: "NOT_STARTED" | "IN_PROGRESS" | "QUALIFIED_AWAITING_CREDIT" | "REWARD_CREDITED";
  expectedRewardKind: "REWARD_POINTS" | "STATEMENT_CREDIT" | "INFORMATIONAL";
  expectedRewardPoints: string | null;       // 4 decimals
  actualRewardPointsCredited: string | null; // 4 decimals
  needsReviewCount: number;
  needsReviewAmount: string;         // 2 decimals
}
```

##### `CampaignProgressPurchaseProductDto`
```typescript
interface CampaignProgressPurchaseProductDto {
  purchaseEventId: string;
  amount: string;          // 2 decimals
  purchaseDate: string | null;    // "YYYY-MM-DD" or null
  merchant: string | null;
  status: "AUTO_ELIGIBLE" | "AUTO_INELIGIBLE" | "NEEDS_REVIEW" | "MANUAL_INCLUDED" | "MANUAL_EXCLUDED";
  override: {
    revisionNo: number;
    operation: "INCLUDE" | "EXCLUDE" | "CLEAR";
    reasonNote: string | null;
    occurredAt: string;
  } | null;
}
```

##### `CampaignOverrideProductDto`
```typescript
interface CampaignOverrideProductDto {
  purchaseEventId: string;
  revisionNo: number;
  operation: "INCLUDE" | "EXCLUDE" | "CLEAR";
  reasonNote: string | null;
  occurredAt: string;
}
```

##### `CampaignRewardCreditProductDto`
```typescript
interface CampaignRewardCreditProductDto {
  creditId: string;
  campaignPeriodId: string;
  rewardAccountId: string;
  revisionNo: number;
  actualPointAmount: string;   // 4 decimals
  expectedPointAmount: string; // 4 decimals
  rewardEventId: string;
  reasonNote: string | null;
  occurredAt: string;
}
```

##### `CampaignReviewCandidateProductDto`
```typescript
interface CampaignReviewCandidateProductDto {
  candidateId: string;
  campaignPeriodId: string;
  sourceSnapshotId: string;
  revisionNo: number;
  operation: "CREATE" | "APPLY" | "DISMISS";
  status: "PENDING" | "APPLIED" | "DISMISSED";
  title: string;
  startsOn: string;
  endsOn: string;
  ruleMode: "TOTAL_SPEND" | "TRANSACTION_COUNT" | "REPEATABLE_SPEND";
  targetSpendAmount: string | null;
  requiredTransactionCount: number | null;
  minimumTransactionAmount: string | null;
  stepSpendAmount: string | null;
  rewardPointsPerStep: string | null;
  maxSteps: number | null;
  rewardKind: "REWARD_POINTS" | "STATEMENT_CREDIT" | "INFORMATIONAL";
  rewardAccountId: string | null;
  expectedRewardPoints: string | null;
  merchantScopeMode: "ALL_MERCHANTS" | "MERCHANT_ALIASES" | "MANUAL_REVIEW_REQUIRED";
  requiredCanonicalMerchantNames: string[] | null;
  allowedMccCodes: string[] | null;
  rewardExpiryDate: string | null;
  proposedCardIds: string[];
  parserType: string | null;
  parserVersion: string | null;
  parserConfidence: string | null;
  occurredAt: string;
  createdAt: string;
}
```

##### `CampaignSourceSnapshotProductDto`
```typescript
interface CampaignSourceSnapshotProductDto {
  sourceSnapshotId: string;
  provider: string;
  sourceType: "MANUAL" | "OFFICIAL_PUBLIC_PAGE" | "IMPORT";
  sourceUrl: string | null;
  externalSourceId: string | null;
  sourceTitle: string | null;
  sourceText: string | null;
  capturedAt: string;
  createdAt: string;
}
```

##### `CampaignSemanticDiffItemDto`
```typescript
interface CampaignSemanticDiffItemDto {
  field: string;
  currentValue: unknown;
  candidateValue: unknown;
}
```

#### 3. Error Codes & HTTP Mapping

| Code | HTTP Status | Description |
|---|---|---|
| `CAMPAIGN_INVALID_INPUT` | 400 | Malformed UUID, invalid date, invalid decimal precision, invalid query/cursor params, or closed body violation |
| `CAMPAIGN_INVALID_RULE` | 400 | Campaign rule shape or reward shape validation failed |
| `CAMPAIGN_NOT_FOUND` | 404 | Campaign period, review candidate, or source snapshot not found or belongs to another user |
| `CAMPAIGN_PURCHASE_NOT_FOUND` | 404 | Purchase event ID not found or belongs to another user |
| `CAMPAIGN_NOT_ACTIVE` | 409 | Operation requires ACTIVE campaign (e.g. review candidate apply, override, or reward credit) |
| `CAMPAIGN_REVIEW_REQUIRED` | 409 | Operation rejected because campaign is still in REVIEW_REQUIRED status |
| `CAMPAIGN_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict (`expectedRevisionNo` or `expectedCampaignRevisionNo` mismatch) |
| `CAMPAIGN_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different request payload |
| `CAMPAIGN_PURCHASE_NEEDS_REVIEW` | 409 | Operation cannot proceed while purchases are in NEEDS_REVIEW status |
| `CAMPAIGN_NOT_QUALIFIED` | 409 | Campaign does not meet authoritative qualification criteria for reward credit confirmation |
| `CAMPAIGN_REWARD_ALREADY_CREDITED` | 409 | Campaign has already confirmed an active reward credit |
| `CAMPAIGN_INVALID_STATE` | 500 | Internal financial/domain state consistency violation |

---

### 7B.7 — Short-Term Goals + Midas + Long-Term Investment

The Short-Term Goals, Midas, and Long-Term Investment product surfaces provide bounded, user-scoped read models, lifecycle state machines, priority sequencing, earmark liquidity tracking, and send task execution boundaries.

#### 1. Endpoint Surface

##### Short-Term Goals (9 Endpoints)
```
IMPLEMENTED  GET   /short-term-goals                           ?midasAccountId=&status=&limit=&after=
IMPLEMENTED  GET   /short-term-goals/:id
IMPLEMENTED  POST  /short-term-goals                           (create goal with optional initial priority)
IMPLEMENTED  POST  /short-term-goals/:id                       (update metadata and funding target OCC)
IMPLEMENTED  POST  /short-term-goals/:id/complete              (transition -> COMPLETED, requires 0.00 bucket balance)
IMPLEMENTED  POST  /short-term-goals/:id/cancel                (transition -> CANCELLED, requires 0.00 bucket balance)
IMPLEMENTED  POST  /short-term-goals/reorder                   (reorder active goal priority sequence)
IMPLEMENTED  POST  /short-term-goals/:id/fund                  (allocate money into goal bucket)
IMPLEMENTED  POST  /short-term-goals/:id/release               (release money from goal bucket)
```

##### Midas Liquidity & Earmarking (4 Endpoints)
```
IMPLEMENTED  GET   /midas/liquidity                            ?midasAccountId=
IMPLEMENTED  GET   /midas/transfers                            ?midasAccountId=&bucketId=&limit=&after=
IMPLEMENTED  POST  /midas/accounts (alias: /midas/setup)       (idempotent setup / link to ASSET ledger account)
IMPLEMENTED  POST  /midas/transfers                            (allocate or transfer between buckets)
IMPLEMENTED  POST  /midas/transfers/:id/reverse                (compensating reversal of transfer)
```

##### Long-Term Investment Tasks (6 Endpoints)
```
IMPLEMENTED  GET   /long-term/tasks                            ?status=&midasAccountId=&limit=&after=
IMPLEMENTED  GET   /long-term/tasks/:id
IMPLEMENTED  POST  /long-term/tasks                            (allocate funds into PENDING_LONG_TERM virtual task)
IMPLEMENTED  POST  /long-term/tasks/:id/mark-sent              (transition -> SENT and create canonical ledger tx)
IMPLEMENTED  POST  /long-term/tasks/:id/reopen                 (reopen SENT -> PENDING and void canonical ledger tx)
IMPLEMENTED  POST  /long-term/tasks/:id/cancel                 (cancel PENDING task and release funds to unallocated)
```

#### 2. Product DTO Shapes

##### `ShortTermGoalProductDto`
```typescript
interface ShortTermGoalProductDto {
  goalId: string;
  midasAccountId: string;
  midasBucketId: string;
  status: "ACTIVE" | "COMPLETED" | "CANCELLED";
  name: string;
  fundingTarget: string;       // 2 decimals (e.g. "50000.00")
  accumulatedAmount: string;   // 2 decimals (e.g. "10000.00")
  remainingToTarget: string;   // 2 decimals (e.g. "40000.00")
  fundingStatus: "EMPTY" | "PARTIAL" | "TARGET_REACHED";
  progressPercentage: number;  // 0 to 100.0
  targetDate: string | null;   // "YYYY-MM-DD"
  maxBudget: string | null;    // 2 decimals
  targetPrice: string | null;  // 2 decimals
  productUrl: string | null;
  note: string | null;
  priority: number | null;     // 1-based integer for ACTIVE goals, null for terminal
  latestRevisionNo: number;
  createdAt: string;           // ISO 8601 UTC
  updatedAt: string;           // ISO 8601 UTC
}
```

##### `MidasLiquidityProductDto`
```typescript
interface MidasBucketProductDto {
  bucketId: string;
  code: string;
  name: string;
  bucketType: "CREDIT_CARD_RESERVE" | "SHORT_TERM_GOAL" | "MEDIUM_TERM_RESERVE" | "INCOME_BUFFER" | "PENDING_LONG_TERM" | "CORE_EMERGENCY_FUND";
  balance: string; // 2 decimals
}

interface MidasLiquidityProductDto {
  midasAccountId: string;
  ledgerAccountId: string;
  currency: string;
  physicalBalance: string;     // 2 decimals (from posted ledger journal entries)
  totalEarmarked: string;      // 2 decimals (sum of positive bucket balances)
  unallocatedBalance: string;  // 2 decimals (physicalBalance - totalEarmarked)
  buckets: MidasBucketProductDto[];
}
```

##### `MidasAllocationTransferProductDto`
```typescript
interface MidasAllocationTransferProductDto {
  transferId: string;
  midasAccountId: string;
  fromBucketId: string | null; // null = unallocated pool
  toBucketId: string | null;   // null = unallocated pool
  amount: string;              // 2 decimals
  occurredAt: string;          // ISO 8601 UTC
  reversalOfTransferId: string | null;
  memo: string | null;
  createdAt: string;           // ISO 8601 UTC
}
```

##### `LongTermTaskProductDto`
```typescript
interface LongTermTaskProductDto {
  taskId: string;
  status: "PENDING" | "SENT" | "CANCELLED";
  revisionNo: number;
  amount: string;              // 2 decimals
  destinationLabel: string | null;
  note: string | null;
  midasAccountId: string;
  pendingBucketId: string;
  allocatedAt: string;         // ISO 8601 UTC
  sentAt: string | null;       // ISO 8601 UTC
  latestMidasAllocationTransferId: string;
  currentSendCanonicalTransactionId: string | null;
  currentSendCanonicalRevisionId: string | null;
  createdAt: string;           // ISO 8601 UTC
}
```

#### 3. Keyset Pagination & Scope-Bound Cursor Contract

All 7B.7 listing endpoints (`GET /short-term-goals`, `GET /midas/transfers`, `GET /long-term/tasks`) use true bounded PostgreSQL reads (`limit + 1`, default 50, max 100) — the application never materializes an unbounded candidate set before slicing to a page. The exact bounded shape per domain:

- **Midas Transfers**: a single bounded keyset SQL query (`ORDER BY occurred_at DESC, id DESC LIMIT limit + 1`) over the transfer history. Unchanged since 7B.7.
- **Long-Term Tasks**: a single bounded keyset SQL query (`ORDER BY created_at DESC, id ASC LIMIT limit + 1`) with user/status/Midas-account/cursor predicates applied in SQL.
- **Short-Term Goals** — three cooperating bounded reads, not one query, because ACTIVE goals are manually (drag-and-drop) ordered rather than keyset-orderable:
  - `status=COMPLETED` / `status=CANCELLED`: a bounded PostgreSQL keyset query (`ORDER BY created_at DESC, id ASC LIMIT limit + 1`), identical in shape to Long-Term's.
  - `status=ACTIVE`: the manual priority ordering is stored as one JSONB array (`short_term_goal_priority_revisions.ordered_goal_ids`). PostgreSQL — not Node — locates the cursor's position and slices the next `limit + 1` IDs via `jsonb_array_elements_text(...) WITH ORDINALITY`; the full array is never loaded into the application.
  - `status` omitted (`ALL`): ACTIVE-ordering page extraction (above) runs first; if it returns fewer than `limit + 1` IDs, the bounded terminal keyset query fills the remainder in the same request. A page can legitimately end on the last ACTIVE item and the next page begin on the first terminal item — this exact seam is covered by a permanent regression test.
  - For all three Short-Term branches, once the bounded candidate goal IDs are known (≤ `limit + 1`), the current/latest revision per goal is fetched via a single `DISTINCT ON (goal_id)` query (not the full per-goal revision history), and each candidate's Midas bucket balance is computed via a single SQL `SUM`/`GROUP BY` aggregate (not raw transfer-history rows) — both bounded to the same ≤ `limit + 1` candidate set.

##### Cursor Isolation Requirements
Cursors are opaque base64url-encoded tokens binding the exact normalized logical query scope:
- **Short-Term Goals Cursor**: `{ v: 1, userId, midasAccountId, status, priority, createdAt, id }`
- **Midas Transfers Cursor**: `{ v: 1, userId, midasAccountId, bucketId, occurredAt, id }`
- **Long-Term Tasks Cursor**: `{ v: 1, userId, midasAccountId, status, createdAt, id }`

##### Query Rejection Policy
Any cursor scope mismatch returns the domain's sanitized `400` error (e.g. `SHORT_TERM_GOAL_INVALID_INPUT`, `MIDAS_INVALID_INPUT`, `LONG_TERM_INVALID_INPUT`):
- Cross-user cursor reuse
- Cross-Midas-account cursor reuse
- Filter shift (e.g. cursor issued under `status=ACTIVE` reused under `status=COMPLETED` or omitted)
- Bucket shift (e.g. Midas cursor issued with `bucketId=A` reused under `bucketId=B` or omitted)
- Malformed cursors (invalid base64url/JSON, missing/invalid fields)
- Unsupported cursor version (`v != 1`) — permanent executable proof for all three domains

#### 4. Error Codes & HTTP Mapping

##### Short-Term Goals Error Codes
| Code | HTTP Status | Description |
|---|---|---|
| `SHORT_TERM_GOAL_INVALID_INPUT` | 400 | Malformed UUID, invalid date, invalid amount, cursor scope mismatch, or closed body schema violation |
| `SHORT_TERM_GOAL_NOT_FOUND` | 404 | Goal ID not found or belongs to another user |
| `SHORT_TERM_GOAL_MIDAS_ACCOUNT_NOT_FOUND` | 404 | Parent Midas account not found or belongs to another user |
| `SHORT_TERM_GOAL_NOT_ACTIVE` | 409 | Operation requires goal to be in ACTIVE status |
| `SHORT_TERM_GOAL_NON_ZERO_BALANCE` | 409 | Cannot complete or cancel goal while linked bucket has non-zero balance |
| `SHORT_TERM_GOAL_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict (`expectedRevisionNo` mismatch) |
| `SHORT_TERM_GOAL_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |
| `SHORT_TERM_GOAL_PRIORITY_COLLISION` | 409 | Priority reordering contains duplicate goal IDs or incomplete active goal set |
| `SHORT_TERM_GOAL_MAX_BUDGET_EXCEEDED` | 409 | Funding transfer would exceed max budget cap for the goal |

##### Midas Error Codes
| Code | HTTP Status | Description |
|---|---|---|
| `MIDAS_INVALID_INPUT` | 400 | Invalid UUID, negative amount, cursor scope mismatch, or closed body schema violation |
| `MIDAS_ACCOUNT_NOT_FOUND` | 404 | Midas account not found or belongs to another user |
| `MIDAS_BUCKET_NOT_FOUND` | 404 | Bucket ID not found or belongs to another user |
| `MIDAS_TRANSFER_NOT_FOUND` | 404 | Transfer ID not found or belongs to another user |
| `MIDAS_ACCOUNT_CONFLICT` | 409 | User already has a Midas account linked to a different ledger account |
| `MIDAS_LEDGER_ACCOUNT_INVALID` | 409 | Linked ledger account must be an active ASSET account matching user currency |
| `MIDAS_BUCKET_CONFLICT` | 409 | Bucket code or singleton bucket constraint violation |
| `MIDAS_INSUFFICIENT_FREE_BALANCE` | 409 | Insufficient unallocated balance for allocation transfer |
| `MIDAS_INSUFFICIENT_BUCKET_BALANCE` | 409 | Source bucket has insufficient funds for transfer |
| `MIDAS_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different parameters |
| `MIDAS_TRANSFER_ALREADY_REVERSED` | 409 | Transfer has already been reversed |
| `MIDAS_BUCKET_INACTIVE` | 409 | Cannot transfer into bucket linked to inactive goal |
| `MIDAS_BUCKET_CAP_EXCEEDED` | 409 | Transfer exceeds maximum budget cap |
| `MIDAS_LONG_TERM_BUCKET_RESTRICTED` | 409 | Direct transfers involving PENDING_LONG_TERM bucket are restricted to Long-Term service |

##### Long-Term Error Codes
| Code | HTTP Status | Description |
|---|---|---|
| `LONG_TERM_INVALID_INPUT` | 400 | Malformed UUID, invalid amount, cursor scope mismatch, or closed body schema violation |
| `LONG_TERM_TASK_NOT_FOUND` | 404 | Long-term task not found or belongs to another user |
| `LONG_TERM_TASK_NOT_PENDING` | 409 | Operation requires task to be in PENDING status |
| `LONG_TERM_TASK_NOT_SENT` | 409 | Operation requires task to be in SENT status |
| `LONG_TERM_TASK_CANCELLED` | 409 | Operation rejected because task is CANCELLED |
| `LONG_TERM_REVISION_CONFLICT` | 409 | Optimistic concurrency conflict (`expectedRevisionNo` mismatch) |
| `LONG_TERM_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |
| `LONG_TERM_INSUFFICIENT_UNALLOCATED` | 409 | Insufficient unallocated balance in Midas account for long-term task |

### 7B.8 — Month-Close

```
ACTIVE  GET   /month-close/preview     ?periodMonth=YYYY-MM
ACTIVE  GET   /month-close             ?limit=&after=&periodMonthFrom=&periodMonthUntil=
ACTIVE  GET   /month-close/:periodMonth
ACTIVE  POST  /month-close             (apply close decision)
```

#### 1. Endpoints & Route Summary

##### `GET /month-close/preview?periodMonth=YYYY-MM`
Returns an authenticated, read-only preview of the Month-Close proposal for the requested calendar month (`periodMonth` format: `YYYY-MM`).
- **Access mode:** Executed inside a PostgreSQL-enforced `REPEATABLE READ READ ONLY` transaction (zero database mutations).
- **Period gate:** Preview is allowed before or after period end (computes live snapshot at query time). If eligible and ready to close, `blockedReason` is `null`.
- **Blocked proposal semantics:** Domain conditions that prevent closure (e.g. unclassified expenses, missing/inactive budget plan, missing Midas account) are returned as **HTTP 200 OK** with `route = "BLOCKED"` and `blockedReason = "<CODE>"`.
  - When blocked by `MONTH_CLOSE_UNCLASSIFIED_EXPENSES` or `MONTH_CLOSE_MIDAS_NOT_FOUND`, the real resolved financial figures are preserved and exposed in the response.
  - When blocked because no active monthly budget plan exists (`MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND` or `MONTH_CLOSE_BUDGET_PLAN_NOT_ACTIVE`), figures that cannot be derived are returned as `null`.
- **Responses:**
  - `200 OK`: Proposal preview calculated. Returns `MonthCloseProposal`:
    *Example when READY (`blockedReason: null`):*
    ```json
    {
      "periodMonth": "2026-08",
      "budgetPlanId": "uuid",
      "budgetPlanRevisionNo": 1,
      "policyVersion": "PERSONAL_BUDGET_V1",
      "currency": "TRY",
      "referenceIncome": "10000.00",
      "mandatory": {
        "ceiling": "4000.00",
        "actualExpense": "3500.00",
        "unused": "500.00"
      },
      "discretionary": {
        "ceiling": "2000.00",
        "actualExpense": "1800.00",
        "unused": "200.00"
      },
      "unclassifiedExpense": "0.00",
      "closeSurplus": "700.00",
      "unappliedPriorAdjustments": "0.00",
      "adjustedRoutableSurplus": "700.00",
      "midasAccountId": "uuid",
      "midasUnallocatedBalance": "1000.00",
      "route": "SHORT_TERM_GOAL",
      "recommendedGoal": {
        "goalId": "uuid",
        "revisionNo": 1,
        "priority": 1,
        "bucketId": "uuid",
        "name": "Emergency Fund",
        "remainingToTarget": "3000.00"
      },
      "fullOfferAmount": "700.00",
      "unroutedRemainderIfFull": "0.00",
      "proposalFingerprint": "64-character-hex-sha256",
      "blockedReason": null
    }
    ```
    *Example when BLOCKED with resolved figures (`MONTH_CLOSE_UNCLASSIFIED_EXPENSES`):*
    ```json
    {
      "periodMonth": "2026-08",
      "budgetPlanId": "uuid",
      "budgetPlanRevisionNo": 1,
      "policyVersion": "PERSONAL_BUDGET_V1",
      "currency": "TRY",
      "referenceIncome": "10000.00",
      "mandatory": {
        "ceiling": "4000.00",
        "actualExpense": "3500.00",
        "unused": "500.00"
      },
      "discretionary": {
        "ceiling": "2000.00",
        "actualExpense": "1800.00",
        "unused": "200.00"
      },
      "unclassifiedExpense": "150.00",
      "closeSurplus": "550.00",
      "unappliedPriorAdjustments": "0.00",
      "adjustedRoutableSurplus": "550.00",
      "midasAccountId": null,
      "midasUnallocatedBalance": null,
      "route": "BLOCKED",
      "recommendedGoal": null,
      "fullOfferAmount": null,
      "unroutedRemainderIfFull": null,
      "proposalFingerprint": "64-character-hex-sha256",
      "blockedReason": "MONTH_CLOSE_UNCLASSIFIED_EXPENSES"
    }
    ```
    *Example when BLOCKED without active budget plan (`MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND`):*
    ```json
    {
      "periodMonth": "2026-08",
      "budgetPlanId": null,
      "budgetPlanRevisionNo": null,
      "policyVersion": null,
      "currency": null,
      "referenceIncome": null,
      "mandatory": null,
      "discretionary": null,
      "unclassifiedExpense": null,
      "closeSurplus": null,
      "unappliedPriorAdjustments": "0.00",
      "adjustedRoutableSurplus": null,
      "midasAccountId": null,
      "midasUnallocatedBalance": null,
      "route": "BLOCKED",
      "recommendedGoal": null,
      "fullOfferAmount": null,
      "unroutedRemainderIfFull": null,
      "proposalFingerprint": "64-character-hex-sha256",
      "blockedReason": "MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND"
    }
    ```
  - `400 Bad Request`: Invalid `periodMonth` format or unexpected/duplicate query parameters (`MONTH_CLOSE_INVALID_INPUT`).
  - `401 Unauthorized`: Missing or invalid authentication session.
  - `500 Internal Server Error`: Unexpected internal failure (`INTERNAL_ERROR`).

##### `GET /month-close?limit=&after=&periodMonthFrom=&periodMonthUntil=`
Returns a bounded, keyset-paginated list of closed month-close records for the authenticated user, ordered strictly by `periodMonth DESC`.
- **Query parameters:**
  - `limit` (optional): Integer `1..100` (default: 50).
  - `after` (optional): Opaque base64url cursor.
  - `periodMonthFrom` (optional): Bounding start month string (`YYYY-MM`).
  - `periodMonthUntil` (optional): Bounding end month string (`YYYY-MM`).
- **Responses:**
  - `200 OK`:
    ```json
    {
      "monthCloses": [
        {
          "monthCloseId": "uuid",
          "userId": "uuid",
          "periodMonth": "2026-08",
          "budgetPlanId": "uuid",
          "budgetPlanRevisionNo": 1,
          "policyVersion": "PERSONAL_BUDGET_V1",
          "currency": "TRY",
          "referenceIncome": "10000.00",
          "mandatory": {
            "ceiling": "4000.00",
            "actualExpense": "3500.00",
            "unused": "500.00"
          },
          "discretionary": {
            "ceiling": "2000.00",
            "actualExpense": "1800.00",
            "unused": "200.00"
          },
          "unclassifiedExpense": "0.00",
          "closeSurplus": "700.00",
          "unappliedPriorAdjustments": "0.00",
          "adjustedRoutableSurplus": "700.00",
          "route": "SHORT_TERM_GOAL",
          "decision": "FULL",
          "midasAccountId": "uuid",
          "targetGoalId": "uuid",
          "targetGoalRevisionNo": 1,
          "targetBucketId": "uuid",
          "fullOfferAmount": "700.00",
          "appliedAmount": "700.00",
          "unroutedAmount": "0.00",
          "midasAllocationTransferId": "uuid",
          "proposalFingerprint": "64-character-hex-sha256",
          "occurredAt": "2026-09-01T12:00:00.000Z",
          "createdAt": "2026-09-01T12:00:00.000Z"
        }
      ],
      "limit": 50,
      "hasMore": false,
      "nextCursor": null
    }
    ```
  - `400 Bad Request`: Malformed cursor, unsupported cursor version (`v != 1`), cross-user cursor tampering, invalid range (`periodMonthFrom > periodMonthUntil`), or unexpected query parameters (`MONTH_CLOSE_INVALID_INPUT`).
  - `401 Unauthorized`: Missing or invalid authentication session.
  - `500 Internal Server Error`: Unexpected internal failure (`INTERNAL_ERROR`).

##### `GET /month-close/:periodMonth`
Returns the product detail DTO of a closed month for the authenticated user.
- **Path parameters:**
  - `periodMonth`: Closed month string (`YYYY-MM`).
- **Responses:**
  - `200 OK`:
    ```json
    {
      "monthClose": {
        "monthCloseId": "uuid",
        "userId": "uuid",
        "periodMonth": "2026-08",
        "budgetPlanId": "uuid",
        "budgetPlanRevisionNo": 1,
        "policyVersion": "PERSONAL_BUDGET_V1",
        "currency": "TRY",
        "referenceIncome": "10000.00",
        "mandatory": {
          "ceiling": "4000.00",
          "actualExpense": "3500.00",
          "unused": "500.00"
        },
        "discretionary": {
          "ceiling": "2000.00",
          "actualExpense": "1800.00",
          "unused": "200.00"
        },
        "unclassifiedExpense": "0.00",
        "closeSurplus": "700.00",
        "unappliedPriorAdjustments": "0.00",
        "adjustedRoutableSurplus": "700.00",
        "route": "SHORT_TERM_GOAL",
        "decision": "FULL",
        "midasAccountId": "uuid",
        "targetGoalId": "uuid",
        "targetGoalRevisionNo": 1,
        "targetBucketId": "uuid",
        "fullOfferAmount": "700.00",
        "appliedAmount": "700.00",
        "unroutedAmount": "0.00",
        "midasAllocationTransferId": "uuid",
        "proposalFingerprint": "64-character-hex-sha256",
        "occurredAt": "2026-09-01T12:00:00.000Z",
        "createdAt": "2026-09-01T12:00:00.000Z"
      }
    }
    ```
  - `400 Bad Request`: Invalid `periodMonth` format (`MONTH_CLOSE_INVALID_INPUT`).
  - `401 Unauthorized`: Missing or invalid authentication session.
  - `404 Not Found`: No month-close record exists for the requested period (`MONTH_CLOSE_NOT_FOUND`).
  - `500 Internal Server Error`: Unexpected internal failure (`INTERNAL_ERROR`).

##### `POST /month-close`
Applies the month-close decision and closes the budget period.
- **Headers:** `Idempotency-Key` (header only, 1..128 characters).
- **Request body (`CloseMonthInput`):**
  *Example for SHORT_TERM_GOAL route with FULL decision:*
  ```json
  {
    "periodMonth": "2026-08",
    "expectedProposalFingerprint": "64-character-hex-sha256",
    "decision": "FULL",
    "occurredAt": "2026-09-01T12:00:00.000Z"
  }
  ```
  *Example for SHORT_TERM_GOAL route with PARTIAL decision:*
  ```json
  {
    "periodMonth": "2026-08",
    "expectedProposalFingerprint": "64-character-hex-sha256",
    "decision": "PARTIAL",
    "partialAmount": "500.00",
    "occurredAt": "2026-09-01T12:00:00.000Z"
  }
  ```
  *Example for SHORT_TERM_GOAL route with SKIP decision:*
  ```json
  {
    "periodMonth": "2026-08",
    "expectedProposalFingerprint": "64-character-hex-sha256",
    "decision": "SKIP",
    "occurredAt": "2026-09-01T12:00:00.000Z"
  }
  ```
  *Example for MEDIUM_TERM_RESERVE or NONE routes (decision omitted / auto-derived):*
  ```json
  {
    "periodMonth": "2026-08",
    "expectedProposalFingerprint": "64-character-hex-sha256",
    "occurredAt": "2026-09-01T12:00:00.000Z"
  }
  ```
- **Field rules:**
  - `periodMonth` (required): Ended month string (`YYYY-MM`). Must be ended in Europe/Istanbul timezone.
  - `expectedProposalFingerprint` (required): 64-character lowercase hex SHA-256 string from preview.
  - `decision` (required `"FULL" | "PARTIAL" | "SKIP"` when route is `SHORT_TERM_GOAL`; forbidden when route is `MEDIUM_TERM_RESERVE` or `NONE`).
  - `partialAmount` (required only when decision is `"PARTIAL"`, forbidden otherwise; must satisfy `0 < partialAmount < fullOfferAmount`).
  - `occurredAt` (required): ISO 8601 timestamp string representing the closing occurrence instant.
- **Responses:**
  - `201 Created`: Fresh month close applied. Returns `{ monthClose: MonthCloseProductDto, idempotentReplay: false }`.
  - `200 OK`: Exact idempotent replay with identical retry-sensitive parameters (including `occurredAt`, route, and decision). Returns `{ monthClose: MonthCloseProductDto, idempotentReplay: true }`.
  - `400 Bad Request`: Malformed period, missing required fields, extraneous fields, invalid decision, partialAmount missing when decision is PARTIAL, partialAmount provided when decision is not PARTIAL, invalid timestamp, missing or invalid `Idempotency-Key` header (`MONTH_CLOSE_INVALID_INPUT`).
  - `401 Unauthorized`: Missing or invalid authentication session.
  - `409 Conflict`:
    - `MONTH_CLOSE_PERIOD_NOT_ENDED`: Period has not yet ended in Europe/Istanbul timezone.
    - `MONTH_CLOSE_ALREADY_CLOSED`: Period is already closed for this user (and key is distinct or replay failed).
    - `MONTH_CLOSE_STALE_PROPOSAL`: Proposal fingerprint mismatch (budget state or figures mutated).
    - `MONTH_CLOSE_IDEMPOTENCY_CONFLICT`: Idempotency key reused with different payload parameters.
    - `MONTH_CLOSE_INSUFFICIENT_LIQUIDITY`: Insufficient unallocated Midas liquidity at apply time.
    - `MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND` / `MONTH_CLOSE_BUDGET_PLAN_NOT_ACTIVE`: Budget plan missing or inactive.
    - `MONTH_CLOSE_UNCLASSIFIED_EXPENSES`: Unclassified expenses exist for the period.
    - `MONTH_CLOSE_MIDAS_NOT_FOUND`: Midas account missing when surplus is non-zero.
  - `500 Internal Server Error`: Unexpected internal failure (`INTERNAL_ERROR`).

#### 2. Keyset Pagination & Cursor Isolation
Cursors are opaque base64url-encoded JSON payloads binding the authenticated user scope and active filters:
- **Cursor schema (`v: 1`):**
  ```json
  {
    "v": 1,
    "userId": "uuid",
    "periodMonthFrom": "2026-01" | null,
    "periodMonthUntil": "2026-12" | null,
    "periodMonth": "2026-08"
  }
  ```
- **Rejection policy:** Mismatched `userId`, unsupported `v != 1`, filter-scope tampering, or invalid JSON/base64url fails closed immediately with `MONTH_CLOSE_INVALID_INPUT` (`400`).

#### 3. Error Codes & HTTP Mapping
The following table documents the domain error codes and their HTTP status mapping across endpoints. Note that while mutation operations (`POST /month-close`) return `409 Conflict` for business blockers, read-only preview (`GET /month-close/preview`) surfaces blocker conditions inside a `200 OK` proposal payload with `route: "BLOCKED"` and `blockedReason: "<CODE>"`.

| Code | HTTP Status | Context / Description |
|---|---|---|
| `MONTH_CLOSE_INVALID_INPUT` | 400 | Malformed period format, invalid UUID, cursor scope mismatch, missing header, or body schema violation |
| `MONTH_CLOSE_NOT_FOUND` | 404 | Month-close record not found for the requested period on `GET /month-close/:periodMonth` |
| `MONTH_CLOSE_PERIOD_NOT_ENDED` | 409 | Period has not yet ended in Europe/Istanbul timezone on `POST /month-close` (allowed on preview) |
| `MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND` | 409 (POST) / 200 (GET) | Active monthly budget plan not found for the period |
| `MONTH_CLOSE_BUDGET_PLAN_NOT_ACTIVE` | 409 (POST) / 200 (GET) | Monthly budget plan is in VOID / inactive state |
| `MONTH_CLOSE_UNCLASSIFIED_EXPENSES` | 409 (POST) / 200 (GET) | Period contains unclassified expenses preventing clean closure |
| `MONTH_CLOSE_MIDAS_NOT_FOUND` | 409 (POST) / 200 (GET) | User does not have a provisioned Midas account when surplus is non-zero |
| `MONTH_CLOSE_INSUFFICIENT_LIQUIDITY` | 409 | Insufficient unallocated Midas liquidity to execute month-close transfer on `POST /month-close` |
| `MONTH_CLOSE_STALE_PROPOSAL` | 409 | Proposal fingerprint mismatch on `POST /month-close` (budget state mutated after preview) |
| `MONTH_CLOSE_ALREADY_CLOSED` | 409 | Period is already closed on `POST /month-close` |
| `MONTH_CLOSE_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload or route on `POST /month-close` |
| `MONTH_CLOSE_INVALID_STATE` | 500 | Inconsistent month-close internal state or invariant violation |

### 7B.9 — Notifications + Imports

```
MOUNTED  GET   /notifications/subscriptions/:id
MOUNTED  GET   /notifications/subscriptions  ?status=&limit=&after=
MOUNTED  POST  /notifications/subscriptions  (register push subscription)
MOUNTED  POST  /notifications/subscriptions/:id/disable  (disable)

MOUNTED  GET   /notifications/events/:id
MOUNTED  GET   /notifications/events    ?date=YYYY-MM-DD&limit=&after=

MOUNTED  GET   /imports/batches/:id
MOUNTED  GET   /imports/batches         ?limit=&after=
MOUNTED  POST  /imports/batches         (stage batch)
MOUNTED  GET   /imports/batches/:id/preview
MOUNTED  POST  /imports/batches/:batchId/rows/:rowId/resolve  (resolve row)
MOUNTED  POST  /imports/batches/:id/apply  (apply ready rows chunk, limit=1..100)

MOUNTED  GET   /imports/rows/:id
MOUNTED  GET   /imports/rows            ?batchId=&status=&limit=&after=
```

#### 1. Endpoint Contracts & DTOs

##### Notifications
- `GET /notifications/subscriptions/:id`
  - **Auth:** Session cookie required.
  - **Response:** `200 OK` with subscription DTO (`subscriptionId`, `userId`, `status`, `revisionNo`, `expirationTime`, `userAgent`, `createdAt`). Push credentials (`endpoint`, `p256dh`, `auth`) and internal counters (`failureCount`, `lastFailureAt`, `revokedAt`) are omitted from GET responses for transport privacy and minimal surface.
  - **Errors:** `404` (`NOTIFICATION_SUBSCRIPTION_NOT_FOUND`), `400` (`NOTIFICATION_INVALID_INPUT` on malformed UUID/query).
- `GET /notifications/subscriptions?status=&limit=&after=`
  - **Auth:** Session cookie required.
  - **Query:** `status` (`ACTIVE | DISABLED`), `limit` (1..100, default 50), `after` (UUID subscriptionId cursor).
  - **Response:** `200 OK` with `{ items: SubscriptionDto[], nextCursor: string | null }`.
  - **Errors:** `400` (`NOTIFICATION_INVALID_INPUT`).
- `POST /notifications/subscriptions`
  - **Auth:** Session cookie required + Same-Origin guard (`Origin` header) + `Idempotency-Key` header.
  - **Body:** `{ endpoint: string, p256dh: string, auth: string, expirationTime?: string | null, userAgent?: string | null, occurredAt: string }` (`occurredAt` is required canonical UTC ISO instant).
  - **Behavior:** Upserts web-push subscription via domain `registerPushSubscription`.
  - **Response:**
    - Fresh registration: `201 Created` with `{ ...SubscriptionDto, idempotentReplay: false }`.
    - Exact replay: `200 OK` with `{ ...SubscriptionDto, idempotentReplay: true }`.
  - **Errors:** `400` (`NOTIFICATION_INVALID_INPUT`), `409` (`NOTIFICATION_IDEMPOTENCY_CONFLICT`, `NOTIFICATION_REVISION_CONFLICT`).
- `POST /notifications/subscriptions/:id/disable`
  - **Auth:** Session cookie required + Same-Origin guard (`Origin` header) + `Idempotency-Key` header.
  - **Body:** `{ disableReason?: string, occurredAt: string }` (`occurredAt` is required canonical UTC ISO instant).
  - **Response:** `200 OK` with updated `{ ...SubscriptionDto, idempotentReplay: boolean }`.
  - **Errors:** `404` (`NOTIFICATION_SUBSCRIPTION_NOT_FOUND`), `400` (`NOTIFICATION_INVALID_INPUT`), `409` (`NOTIFICATION_SUBSCRIPTION_DISABLED`, `NOTIFICATION_IDEMPOTENCY_CONFLICT`).
- `GET /notifications/events/:id`
  - **Auth:** Session cookie required.
  - **Response:** `200 OK` with event DTO (`id`, `userId`, `notificationType`, `subjectId`, `scheduledLocalDate`, `scheduledFor`, `createdAt`). Push delivery payload is omitted at the HTTP layer to keep the contract minimal and prevent any financial leakage.
  - **Errors:** `404` (`NOTIFICATION_EVENT_NOT_FOUND`), `400` (`NOTIFICATION_INVALID_INPUT`).
- `GET /notifications/events?date=YYYY-MM-DD&limit=&after=`
  - **Auth:** Session cookie required.
  - **Query:** `date` (required ISO date `YYYY-MM-DD`), `limit` (1..100, default 50), `after` (UUID eventId cursor).
  - **Response:** `200 OK` with `{ items: EventDto[], nextCursor: string | null }`.
  - **Errors:** `400` (`NOTIFICATION_INVALID_INPUT`).

##### Imports
- `GET /imports/batches/:id`
  - **Auth:** Session cookie required.
  - **Response:** `200 OK` with `ImportBatchSummary` DTO (`id`, `userId`, `provider`, `sourceKind`, `sourceContentHash`, `sourceFileName`, `parserType`, `parserVersion`, `observedAt`, `createdAt`, `totalRows`, `readyCount`, `needsReviewCount`, `possibleDuplicateCount`, `exactDuplicateCount`, `appliedCount`, `linkedCount`, `skippedCount`, `unsupportedCount`).
  - **Errors:** `404` (`IMPORT_BATCH_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`).
- `GET /imports/batches?limit=&after=`
  - **Auth:** Session cookie required.
  - **Query:** `limit` (1..100, default 50), `after` (UUID batch id cursor).
  - **Response:** `200 OK` with `{ items: ImportBatchSummary[], nextCursor: string | null }`.
  - **Errors:** `400` (`IMPORT_INVALID_INPUT`).
- `POST /imports/batches`
  - **Auth:** Session cookie required + Same-Origin guard (`Origin` header).
  - **Body:** `{ provider?: string, sourceKind: "NORMALIZED_ROWS" | "GENERIC_CSV_V1", sourceContent?: string, sourceContentHash?: string, sourceFileName?: string | null, parserType?: string, parserVersion?: string, observedAt: string, rows?: RawImportRowInput[] }` (`observedAt` is required canonical UTC ISO instant).
  - **Conditional Semantics:**
    - If `sourceKind === "GENERIC_CSV_V1"`: Requires `sourceContent` (CSV text up to 10 MiB) which is parsed by the server's generic CSV parser.
    - If `sourceKind === "NORMALIZED_ROWS"`: Requires pre-normalized `rows` array.
  - **Response:**
    - Fresh stage: `201 Created` with `{ batch: ImportBatchSummary, rows: ImportRowDetail[], idempotentReplay: false }`.
    - Exact replay: `200 OK` with `{ batch: ImportBatchSummary, rows: ImportRowDetail[], idempotentReplay: true }`.
  - **Errors:** `400` (`IMPORT_INVALID_INPUT`), `413` (`IMPORT_INVALID_INPUT` on payload or sourceContent exceeding byte ceiling).
- `GET /imports/batches/:id/preview`
  - **Auth:** Session cookie required.
  - **Response:** `200 OK` with `{ batch: ImportBatchSummary, rowSample: ImportRowDetail[], rowSampleLimit: 25 }`.
  - **Semantics:** Persisted batch preview reading already-staged rows (not a pre-stage dry-run). Returns batch summary and at most 25 representative sample rows to prevent unbounded N-per-row materialization on large batches (e.g. 5,000 rows). Full row exploration is paged via `GET /imports/rows`.
  - **Errors:** `404` (`IMPORT_BATCH_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`).
- `POST /imports/batches/:batchId/rows/:rowId/resolve`
  - **Auth:** Session cookie required + Same-Origin guard (`Origin` header) + `Idempotency-Key` header.
  - **Body:**
    ```json
    {
      "expectedRevisionNo": 1,
      "action": "CONFIRM_IMPORT",
      "resolvedMappings": {
        "cardId": "uuid",
        "purchaseCategory": "MANDATORY",
        "shortTermGoalId": "uuid",
        "incomeSourceId": "uuid",
        "destinationAccountId": "uuid"
      },
      "linkTarget": {
        "targetType": "CREDIT_CARD_PURCHASE",
        "targetId": "uuid"
      },
      "reasonNote": "Optional note"
    }
    ```
    - Allowed `action`: `"CONFIRM_IMPORT" | "LINK_EXISTING" | "RESOLVE_MAPPINGS" | "SKIP"`.
    - Allowed `purchaseCategory`: `"MANDATORY" | "DISCRETIONARY" | "SHORT_TERM_PURCHASE" | "UNCLASSIFIED"`.
    - Allowed `targetType`: `"CREDIT_CARD_PURCHASE" | "INCOME_RECEIPT"`.
  - **Response:** `200 OK` with `{ row: ImportRowDetail, idempotentReplay: boolean }`.
  - **Errors:** `404` (`IMPORT_ROW_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`), `409` (`IMPORT_REVISION_CONFLICT`, `IMPORT_IDEMPOTENCY_CONFLICT`, `IMPORT_NEEDS_REVIEW`, `IMPORT_POSSIBLE_DUPLICATE`, `IMPORT_EXACT_DUPLICATE`, `IMPORT_INVALID_STATE`).
- `POST /imports/batches/:id/apply`
  - **Auth:** Session cookie required + Same-Origin guard (`Origin` header).
  - **Query:** `limit` (optional integer 1..100, default 50).
  - **Body:** Optional empty JSON object (`{}`).
  - **Behavior:** Bounded chunk execution. Queries up to `limit` READY rows directly from the DB, sequentially applies them in individual transactions, and computes remaining count. Safe partial progress on failure. Frontend repeats requests while `hasMore: true`.
  - **Response:** `200 OK` with:
    ```json
    {
      "appliedCount": 48,
      "failedCount": 2,
      "remainingReadyCount": 137,
      "hasMore": true,
      "results": [
        {
          "importRowId": "uuid",
          "status": "APPLIED",
          "result": { ... }
        },
        {
          "importRowId": "uuid",
          "status": "FAILED",
          "errorCode": "IMPORT_MISSING_CARD_MAPPING",
          "errorMessage": "..."
        }
      ]
    }
    ```
    Result status values: `"APPLIED" | "EXACT_DUPLICATE" | "FAILED"`.
  - **Errors:** `404` (`IMPORT_BATCH_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`), `409` (`IMPORT_INVALID_STATE`).
- `GET /imports/rows/:id`
  - **Auth:** Session cookie required.
  - **Response:** `200 OK` with `ImportRowDetail` DTO (`id`, `userId`, `batchId`, `rowOrdinal`, `recordType`, `latestRevisionNo`, `status`, `payload`, `occurredAt`, `externalIdentityPresent`, `duplicateCandidates`, `result`).
  - **Errors:** `404` (`IMPORT_ROW_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`).
- `GET /imports/rows?batchId=&status=&limit=&after=`
  - **Auth:** Session cookie required.
  - **Query:** `batchId` (required UUID), `status` (optional `READY | NEEDS_REVIEW | POSSIBLE_DUPLICATE | EXACT_DUPLICATE | APPLIED | LINKED_EXISTING | SKIPPED | UNSUPPORTED`), `limit` (1..100, default 50), `after` (UUID import-row id cursor).
  - **Behavior:** Status filtering is evaluated DB-side on the latest revision of each row before keyset pagination cutoff (`LIMIT limit + 1`), guaranteeing exact limit semantics. Selected rows are batch-materialized in a constant query count without N+1 queries.
  - **Response:** `200 OK` with `{ items: ImportRowDetail[], nextCursor: string | null }`.
  - **Errors:** `404` (`IMPORT_BATCH_NOT_FOUND`), `400` (`IMPORT_INVALID_INPUT`).

#### 2. Keyset Pagination & Isolation
7B.9 Notifications/Imports list routes use direct UUID keyset coordinates via `after`. Ownership is independently enforced by authenticated user scope and parent-resource checks:
- Subscription list: `after = subscriptionId` (ordered by `subscription_id ASC`, scoped to authenticated `userId`)
- Notification event list: `after = eventId` (ordered by `id ASC`, scoped to authenticated `userId` and `date`)
- Import batch list: `after = batchId` (ordered by `id ASC`, scoped to authenticated `userId`)
- Import row list: `after = rowId` (ordered by `id ASC`, scoped to authenticated `userId` and `batchId`)

#### 3. Error Codes & HTTP Mapping

| Code | HTTP Status | Context / Description |
|---|---|---|
| `NOTIFICATION_INVALID_INPUT` | 400 | Malformed query parameters, invalid UUID, or invalid body schema |
| `NOTIFICATION_SUBSCRIPTION_NOT_FOUND` | 404 | Subscription ID not found or belongs to another user |
| `NOTIFICATION_SUBSCRIPTION_DISABLED` | 409 | Subscription is already disabled |
| `NOTIFICATION_REVISION_CONFLICT` | 409 | Subscription revision conflict |
| `NOTIFICATION_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |
| `NOTIFICATION_EVENT_NOT_FOUND` | 404 | Notification event ID not found or belongs to another user |
| `NOTIFICATION_INVALID_STATE` | 500 | Inconsistent notification state |
| `IMPORT_INVALID_INPUT` | 400 | Invalid payload, unknown CSV dialect, missing required parameters, or invalid action |
| `IMPORT_BATCH_NOT_FOUND` | 404 | Batch ID not found or belongs to another user |
| `IMPORT_ROW_NOT_FOUND` | 404 | Row ID not found or belongs to another user |
| `IMPORT_REVISION_CONFLICT` | 409 | `expectedRevisionNo` mismatch when resolving an import row |
| `IMPORT_IDEMPOTENCY_CONFLICT` | 409 | Idempotency key already used with different payload |
| `IMPORT_NEEDS_REVIEW` | 409 | Row requires manual resolution before apply |
| `IMPORT_POSSIBLE_DUPLICATE` | 409 | Row has duplicate candidates requiring review |
| `IMPORT_EXACT_DUPLICATE` | 409 | Row has an exact duplicate match |
| `IMPORT_UNSUPPORTED_RECORD` | 422 | Record type or schema is unsupported for automated apply |
| `IMPORT_TARGET_NOT_FOUND` | 404 | Target entity for link/import not found |
| `IMPORT_TARGET_MISMATCH` | 409 | Target entity attributes do not match row |
| `IMPORT_MISSING_CARD_MAPPING` | 409 | Missing card mapping for card purchase row |
| `IMPORT_MISSING_INCOME_MAPPING` | 409 | Missing income mapping for income receipt row |
| `IMPORT_MISSING_EXPENSE_MAPPING` | 409 | Missing expense mapping for expense row |
| `IMPORT_INVALID_STATE` | 409 | Attempting to apply or resolve a batch/row in an incompatible terminal state |
| `INTERNAL_ERROR` | 500 | Internal server or unhandled database error |

---

## 8. System/Operator-Only Operations

The following capabilities exist in the codebase but are **deliberately not exposed as
product HTTP routes**. They must never be callable by the frontend or treated as product API.

| Capability | Why not exposed |
|-----------|----------------|
| Raw ledger posting (`postJournalEntry`) | Internal infrastructure; financial integrity requires domain-level orchestration |
| Database migrations (`applyMigrations`) | Operator-only; run via Drizzle CLI at deploy time |
| Encrypted backup / restore (`runDatabaseBackup`, restore) | Operator-only; triggered by Cloudflare cron or manual operator command |
| Cron handler execution (notification scheduler, checkpoint processor, backup) | System-internal; invoked by Cloudflare scheduler, not HTTP |
| Notification scheduler invocation (`runNotificationScheduler`) | System-internal |
| Budget checkpoint processing (`processPendingBudgetV2CheckpointRequests`) | System-internal; triggered hourly by cron |
| Checkpoint report construction / forging | Internal to the checkpoint processor; never a direct HTTP action |
| Arbitrary recommendation execution | Recommendation outcomes are derived by the domain; no "force execute" endpoint |
| Ledger account creation / archival (`createLedgerAccount`, `archiveLedgerAccount`) | Infrastructure; provisioned inside domain service transactions, not directly |
| Merchant alias resolution (`resolveCanonicalMerchantName`) | Internal; resolved by campaign domain during purchase processing |

---

## 9. Proposed 7B.1–7B.9 Implementation Sequence

This sequence is derived from the completed domain source inventory.

| Checkpoint | Domain Family | Status | Notes |
|-----------|--------------|--------|-------|
| **7B.1** | Transactions + Ledger (read model first) | COMPLETED | Core financial primitive. Read-only HTTP surface and product ledger provisioning. |
| **7B.2** | Income (sources, entitlements, receipts, settlements) | COMPLETED | Settlement state references ledger balances. |
| **7B.3** | Credit Cards (cards, statements, payments, reconciliation) | COMPLETED | Multi-card management, billing cycle statements, payments, splits. |
| **7B.4** | People + Family (persons, obligations, settlements) | COMPLETED | Independent person CRUD; obligation ledger reconciliation. |
| **7B.5** | Rewards (accounts, events) | COMPLETED | Reward accounts, point accruals, and redemptions. |
| **7B.6** | Campaigns (periods, review candidates, progress) | COMPLETED | Card/bank merchant campaigns and spending tracking. |
| **7B.7** | Short-Term Goals + Midas + Long-Term Investment | COMPLETED | Liquidity group; Midas and long-term transfers. |
| **7B.8** | Month-Close | COMPLETED | Accounting period close, proposal preview, and settlement apply. |
| **7B.9** | Notifications + Imports | COMPLETED | Web-push subscriptions, notification events, and batch CSV imports. |

---

## 10. Security Response Headers

The following headers are set globally on every response:

| Header | Value |
|--------|-------|
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Request-Id` | Per-request UUID (also returned in response) |

`Cache-Control: no-store` is additionally set on all `/auth/*` routes.

---

## 11. Backend Code Freeze Status

> **PRE-FRONTEND BACKEND CODE FREEZE: RE-FROZEN AFTER PRODUCT GAP PATCH**

All planned product HTTP surfaces, including the Frontend-Enabling Product Gap Patch (Spending Categories, Quick Entry Templates, Manual Expenses, Smart Receivable Waterfall Settlement, Notifications V1 Expansion, Passkey Reauth), have been mounted, guarded with Same-Origin protection, keyset-paginated, migration-backed (0000–0078), and covered by comprehensive contract and integration test suites.

The backend core and HTTP product surfaces are fully frozen.

---

## 12. Frontend-Enabling Product Gap Patch Specifications

### 12.1 Spending Categories & Metadata (`/spending/*`)
- `GET /spending/categories`: Lists all active spending categories for user. Auto-seeds 14 default starter categories (`Market`, `Dışarıda Yemek`, `Ulaşım`, `Akaryakıt`, `Sağlık`, `Giyim`, `Eğlence`, `Abonelikler`, `Eğitim`, `Seyahat`, `Ev`, `Yurt Ücreti`, `Hediye`, `Diğer`) on first fetch.
- `POST /spending/categories`: Creates custom category (`name`, `defaultBudgetCategory`, `sortOrder`).
- `PUT /spending/categories/:id`: Updates category properties.
- `POST /spending/categories/:id/archive`: Soft-archives category (`status = 'ARCHIVED'`).
- `GET /spending/category-assignments`: Resolves category assignments by `subjectType` and `subjectIds` / `subjectId`.
- `POST /spending/category-assignments`: Upserts assignment (`subjectType`, `subjectId`, `categoryId`).
- `GET /spending/summary?periodMonth=YYYY-MM`: Returns classified category aggregation (`totalPersonalSpending`, `categories`, `unclassifiedAmount`).

### 12.2 Synced Quick-Entry Templates (`/quick-entry/*`)
- Client-synced quick entry definitions stored on server for cross-device consistency.
- **Explicit Invariant:** There is **NO `/quick-entry/templates/:id/execute` endpoint**. Templates are client UX blueprints. Execution flows through canonical domain APIs (`/manual-expenses`, `/credit-cards/*`, etc.).
- `GET /quick-entry/templates`: Lists templates ordered by `sortOrder ASC`.
- `POST /quick-entry/templates`: Creates template (`name`, `templateType`, `config`, `sortOrder`).
- `POST /quick-entry/templates/:id`: Updates template properties.
- `POST /quick-entry/templates/:id/archive`: Soft-archives template (`status = 'ARCHIVED'`).

### 12.3 Manual Expenses (`/manual-expenses/*`)
- Canonical `MANUAL_EXPENSE` transactions with balanced double-entry ledger posting (DR System Expense Account, CR Source Asset Account).
- `GET /manual-expenses`: Lists manual expenses with pagination (`limit`, `status`, `beforeOccurredAt`, `beforeTransactionId`).
- `GET /manual-expenses/:id`: Fetches single expense by ID.
- `POST /manual-expenses`: Creates manual expense. Requires `Idempotency-Key` header.
- `POST /manual-expenses/:id`: Updates manual expense. Requires `Idempotency-Key` header and `expectedRevisionNo`.
- `POST /manual-expenses/:id/void`: Voids manual expense and posts reversing ledger lines. Requires `Idempotency-Key` header and `expectedRevisionNo`.

### 12.4 Smart Receivable Settlement & Waterfall (`/people/*`)
- `GET /people/:personId/balance-summary`: Computes person net balance. For `relationship = 'FRIEND'`, computes `friendCeilingRoundedAmount` rounding up to the nearest 5 TL (e.g. 142.30 -> 145.00).
- `POST /people/:personId/settle-receivables`: Multi-obligation settlement with deterministic ordering (`dueDate ASC, obligationId ASC`) and automated overpayment waterfall:
  1. Credit Card Reserve (if available and open statement liability exists).
  2. Short-Term Goals (sorted by priority and target date).
  3. Long-Term Investment / Unallocated cash buffer.

### 12.5 Notifications V1 Expansion
- Expanded notification events with `dedupeKey` unique constraint on `(user_id, dedupe_key)`.
- Event types: `CREDIT_CARD_DUE`, `CREDIT_CARD_DUE_SOON`, `BUDGET_THRESHOLD`, `NO_SPEND_CHECK`.
- Privacy-safe payloads: Never expose raw monetary balances or card numbers in notifications.
- Automatic dedupe key collapse for threshold progression (skips redundant intermediate tiers).

### 12.6 Passkey Reauthentication (`/auth/passkey/reauth/*`)
- Step-up reauthentication for sensitive actions without session mutation.
- `POST /auth/passkey/reauth/options`: Generates challenge with purpose `REAUTH` for active user credentials.
- `POST /auth/passkey/reauth/verify`: Verifies authenticator assertion. Consumes `REAUTH` challenge atomically.
- **Strict Isolation Invariant:** Returns `{ verified: true, credential }`. **Never** calls `createSession`, never sets or modifies `Set-Cookie` (`__Host-gg_session`).


