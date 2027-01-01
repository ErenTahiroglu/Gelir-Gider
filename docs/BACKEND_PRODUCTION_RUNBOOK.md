# Gelir-Gider Backend Production Runbook

Operational procedures, security constraints, deployment gates, and configuration requirements for the Gelir-Gider backend core.

---

## 1. System Requirements & Installation

- **Node.js:** `>= 20.0.0` (Node 22 LTS recommended)
- **npm:** `>= 10.0.0`

### Clean-Install Flow
To guarantee reproducible builds without stale artifacts or package dependencies:
```bash
rm -rf node_modules
npm ci
```

---

## 2. Release & Quality Gates

Every release candidate must pass all validation gates locally and in CI before deployment:

1. **Full Quality Suite:**
   ```bash
   npm run check
   ```
   Runs `cf-typegen`, `typecheck`, `lint`, `format:check`, and `test`. The numbers of the exact commit are in its CI run.

2. **PostgreSQL Runtime Verification (PGlite):**
   ```bash
   npm run test:pg
   ```
   Runs the complete disposable PGlite migration chain and all domain runtime
   regression suites including the 7B.0 correctness and 7B.1-R1 transaction/ledger read models. This is a
   **required CI gate** — not local-report-only.

3. **Schema Drift Check:**
   ```bash
   DATABASE_URL="postgres://dummy:dummy@localhost:5432/dummy" npx drizzle-kit generate
   ```
   **Expected Output:** `No schema changes, nothing to migrate`

4. **Cloudflare Worker Dry-Run:**
   ```bash
   npx wrangler deploy --dry-run
   ```
   Verifies bundle compilation, size limits, syntax, and binding mappings without modifying remote infrastructure.

5. **Dependency Audit:**
   ```bash
   npm audit --audit-level=high
   ```
   Ensures zero High or Critical vulnerabilities.

---

## 3. Configuration & Secret Inventory

| Variable | Type | Secret? | Description / Requirements |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | String | **YES** | PostgreSQL connection string (Neon pooler/direct connection, `sslmode=require`). Format: `postgresql://...` |
| `WEBAUTHN_RP_ID` | String | No | Relying Party ID for WebAuthn passkey operations (domain name, e.g., `gelir-gider.app` or `localhost`). |
| `WEBAUTHN_RP_NAME` | String | No | Human-readable Relying Party Name (e.g., `Gelir Gider`). |
| `WEBAUTHN_ORIGIN` | String | No | Authorized origin for WebAuthn ceremony and Same-Origin CSRF guard (e.g., `https://gelir-gider.app` or `http://localhost:8787`). |
| `BOOTSTRAP_TOKEN_HASH` | String | **YES** | Hex-encoded SHA-256 hash of single-use bootstrap administrative token for passkey enrollment (64 lowercase hex characters). |
| `WEB_PUSH_VAPID_SUBJECT` | String | No | Web Push VAPID contact URI (required when push delivery is used; trimmed non-empty `mailto:<address>` or `https://...` URL). |
| `WEB_PUSH_VAPID_PUBLIC_KEY` | String | No | 65-byte uncompressed P-256 public key (strict unpadded base64url). |
| `WEB_PUSH_VAPID_PRIVATE_KEY` | String | **YES** | 32-byte P-256 private scalar (strict unpadded base64url). |
| `BACKUP_ENCRYPTION_KEY` | String | **YES** | 32-byte AES-256-GCM symmetric encryption key (strict unpadded base64url). |
| `BACKUP_ENCRYPTION_KEY_ID` | String | No | Optional key generation identifier tag (defaults to `v1`; 1–64 chars, letters/digits/underscore/hyphen only). |
| `AUTH_RATE_LIMITER` | Binding | No | Cloudflare Worker Rate Limiter binding for authentication routes. |
| `BACKUP_BUCKET` | Binding | No | Cloudflare R2 bucket binding mapped to `gelir-gider-backups`. |

---

## 4. Production Deployment Procedure

### Cloudflare Worker Deployment
```bash
# 1. Verify secrets are populated in target environment
npx wrangler secret list

# 2. Deploy Worker
npx wrangler deploy
```

---

## 5. Scheduled Workers (Cron Triggers)

The Worker defines two automated cron triggers in `wrangler.jsonc` and `src/index.ts`:

1. **`0 * * * *` (Hourly at minute 0):**
   - **Notification Scheduler:** Evaluates notification events, builds delivery plans, and delivers Web Push payloads via VAPID.
   - **Budget V2 Pending Checkpoint Processor:** Discovers and persists pending Budget V2 checkpoints independently.
   - Failure boundary: Sanitized; never leaks secrets or payloads into logs.

2. **`17 2 * * *` (Daily at 02:17 UTC):**
   - **Encrypted Database Backup:** Dumps database tables, encrypts payload using AES-256-GCM with `BACKUP_ENCRYPTION_KEY`, uploads to `BACKUP_BUCKET` in R2, records status, and triggers retention cleanup for completed snapshots.

---

## 6. Endpoints: `/health` vs `/ready`

- **`GET /health`:**
  - Fast, stateless liveness check.
  - Returns `200 OK` (`{"status":"ok","service":"gelir-gider-api"}`) without connecting to the database or reading secrets.
  - Used for edge routing health checks and process monitoring.

- **`GET /ready`:**
  - Deep readiness check.
  - Attempts a live `SELECT 1` query to Neon PostgreSQL via `DATABASE_URL`.
  - On success: Returns `200 OK` (`{"status":"ready"}`).
  - On failure: Returns `503 Service Unavailable` (`{"status":"not_ready"}`) and logs a sanitized `READINESS_FAILED` event internally without leaking connection parameters, hostnames, or credentials.

---

## 7. Database Migration Procedure

1. **Immutability:**
   - A migration that was pushed is immutable (`0000` through `0100` now).
   - Any new database changes must be added forward-only as new sequential migration files.

2. **Application Flow:**
   - Execute migration runner or apply migrations against target PostgreSQL instance.
   - Always verify journal integrity: `_journal.json` version, sequence indices, and timestamps must match migration files.
   - Execute schema drift check to confirm zero discrepancies between Drizzle schema definitions and migrations:
     ```bash
     DATABASE_URL="postgres://dummy:dummy@localhost:5432/dummy" npx drizzle-kit generate
     ```

---

## 8. Backup Encryption & Custody

- Backups are encrypted at rest using authenticated symmetric encryption (**AES-256-GCM**).
- `BACKUP_ENCRYPTION_KEY` is a 32-byte cryptographic key stored independently in Cloudflare Worker secrets and operator offline storage. It is **never** stored in the database or in R2.
- A backup envelope (`GG_BACKUP` format `V1`, `src/backups/crypto.ts`) is a JSON document with these plaintext fields: `magic`, `formatVersion`, `backupId`, `createdAt`, `keyId`, `algorithm`, `ivBase64`, `ciphertextBase64`, `ciphertextSha256`. There is no separate `authTag` field: the AES-GCM authentication tag is part of `ciphertextBase64`. There is no `schemaVersion` field in the envelope; the table schema fingerprint and row counts are inside the encrypted payload (manifest).
- The six header fields `magic`, `formatVersion`, `backupId`, `createdAt`, `keyId` and `algorithm` are bound into the AES-GCM tag as Additional Authenticated Data. A change to any of them, to the IV or to the ciphertext makes decryption fail.
- **Key Rotation:** When generating a new key, update `BACKUP_ENCRYPTION_KEY` and set `BACKUP_ENCRYPTION_KEY_ID` to the new version (e.g., `v2`). Historical backups remain decryptable only if the operator keeps the historical key. The restore tool reads ONE key from `BACKUP_ENCRYPTION_KEY` per run and does not look up a key by `keyId`; the operator must supply the key that matches the backup. `--expect-key-id <id>` makes the tool stop before decryption if the envelope `keyId` differs.

---

## 9. Disaster Recovery & Restore Safety Principles

> [!CAUTION]
> **RESTORE SAFETY RULES:**
> 1. **Never restore over an active production database.**
> 2. **Always test restore on a disposable database target first.**
> 3. The restore utility requires `--confirm-empty-target` AND checks that every backup table in the target has zero rows. It refuses to run otherwise. There is no override option.

> 4. The database role must own the tables (it need not be a superuser). The tool switches the application triggers off and on again inside its one transaction (`ALTER TABLE ... DISABLE/ENABLE TRIGGER USER`). A role that only has data privileges stops with error `42501` and writes nothing.
> 5. All migrations of the backup's schema version must be applied to the target first. The tool refuses another table schema, and a target on which an application trigger is already off.

`scripts/pg-restore-cli-real-verify.ts` proves these rules in CI on real PostgreSQL with synthetic records: a non-superuser owner restores an encrypted backup with this tool; a wrong key, a changed header, a non-owner role, a refused row and a content difference each leave the target empty with its triggers on. The test replaces only the database driver (the production driver uses WebSocket). Timestamps in a backup have millisecond precision.

Restore Flow:
1. Provision a clean, empty disposable PostgreSQL instance and apply all migrations with the role that will run the restore.
2. Fetch encrypted backup object from R2.
3. Decrypt the snapshot with the key that matches the backup's `keyId` (supplied by the operator in `BACKUP_ENCRYPTION_KEY`; optionally check with `--expect-key-id`).
4. Verify the ciphertext SHA-256, the manifest hash, the table schema fingerprint and the per-table row counts.
   These checks do not show that the backup is the newest one: an older valid backup also passes. Compare `backupId` and `createdAt` with the backup you expect.
5. Ingest snapshot into target database.
6. Verify ledger balance consistency and invariant triggers.

---

## 10. Bootstrap & Passkey Registration Flow

1. Operator generates a high-entropy single-use bootstrap secret: `BOOTSTRAP_TOKEN`.
2. Compute `BOOTSTRAP_TOKEN_HASH = SHA256(BOOTSTRAP_TOKEN)`.
3. Set `BOOTSTRAP_TOKEN_HASH` in Worker secrets.
4. Client sends bootstrap request to `/auth/bootstrap` with `BOOTSTRAP_TOKEN`.
5. Backend verifies constant-time hash equality, establishes single-user record if not present, and issues a short-lived `ENROLLMENT_GRANT`.
6. Client invokes WebAuthn passkey registration (`/auth/passkey/register/options` and `/auth/passkey/register/verify`).
7. Backend stores public key credential and issues backup recovery codes.

---

## 11. Credential Rotation Procedures

1. **Database Password Rotation (Neon):**
   - Generate new role password in Neon Console.
   - Update `DATABASE_URL` in Cloudflare Worker secrets.
   - Verify `/ready` returns `200 OK`.
   - Revoke old password.

2. **Web Push VAPID Key Rotation:**
   - Generate new P-256 key pair.
   - Update `WEB_PUSH_VAPID_PUBLIC_KEY` and `WEB_PUSH_VAPID_PRIVATE_KEY` secrets.
   - Update `WEB_PUSH_VAPID_SUBJECT` contact URI if needed.
   - Notify client for push subscription refresh.

3. **Backup Encryption Key Rotation:**
   - Generate new 32-byte base64url key.
   - Update `BACKUP_ENCRYPTION_KEY` and bump `BACKUP_ENCRYPTION_KEY_ID`.
   - Next scheduled backup will automatically use the new key generation.

---

## 12. Release Rollback Principles

1. **Code Rollbacks:** Cloudflare Workers supports instant rollback to prior deployment versions via Worker Versioning / Deployments.
2. **Forward-Only Database Changes:** Because database migrations are forward-compatible and additive, code rollbacks within a release boundary do not require database down-migrations.
3. **Immutable Audited Ledger:** Ledger transactions and revisions are append-only; state corrections are performed via reversing entries, never destructive row mutation.

---

## 13. Same-Origin Architecture (Locked — Checkpoint 7B.0)

The backend is locked to a **single Cloudflare Worker, single origin** architecture:

- One Worker (`gelir-gider-api`) serves both API routes and (future) static frontend assets
- Hono routes (`/auth`, `/budget-v2`, `/transactions`, `/ledger`, and future domain routers) all on the same origin
- **No Vercel/Render adapter; no separate API origin; no permissive CORS**
- Every cookie-authenticated unsafe HTTP method (POST/PUT/PATCH/DELETE) must carry an `Origin` header matching `WEBAUTHN_ORIGIN`
- Safe methods (GET/HEAD/OPTIONS) are untouched by the origin guard
- `SameSite=Strict` on the session cookie provides defence-in-depth against cross-site sends
- The same-origin guard is NOT a CORS mechanism; it adds no `Access-Control-*` headers

The application origin is read from `WEBAUTHN_ORIGIN` config — never hard-coded — preserving local development testability.

---

## 14. Release Status Classification

| Component | Status | Notes |
| :--- | :--- | :--- |
| **BACKEND CORE** | **READY** | All domain calculations, invariants, and tests passing (185 suites, 2651 tests). |
| **FINANCIAL DOMAIN SERVICES** | **READY** | Implemented as internal TypeScript domain services (see 7B.0 inventory). |
| **DATABASE MIGRATIONS** | **READY through 0100** | 101 migration files verified and immutable. Future migrations start at 0101+. |
| **AUTH CORE** | **READY** | WebAuthn / Passkey, session cookies, rate limiter, recovery. |
| **SCHEDULED NOTIFICATIONS** | **READY** | Push notification queue and VAPID transport (`0 * * * *`). |
| **SCHEDULED BUDGET CHECKPOINTS** | **READY** | Pending Budget V2 checkpoint processor (`0 * * * *`). |
| **BACKUP / RESTORE CODE** | **READY** | AES-256-GCM bounded envelope encryption (10 MiB plaintext ceiling, chunked DB export) and retention logic (`17 2 * * *`). |
| **HTTP TRANSPORT HELPERS** | **READY** | Shared transport layer (7B.0): UUID, instant, idempotency, origin guard. |
| **AUTH HTTP ADAPTER** | **READY** | `/auth/*` routes complete and tested. |
| **BUDGET V2 HTTP ADAPTER** | **READY** | `/budget-v2/*` routes complete, CSRF-guarded, and tested. |
| **TRANSACTIONS & LEDGER READ & PROVISIONING HTTP ADAPTER** | **READY (Checkpoint 7B.2-R1)** | `/transactions` read-only and `/ledger` read & product account provisioning (`POST /ledger/accounts`) complete, tested, and guarded. Generic transaction/journal writes remain strictly unexposed to prevent domain bypass. |
| **LEDGER ACCOUNT PRODUCT PROVISIONING** | **READY** | Safe namespaced `USR_*` product account metadata creation (`POST /ledger/accounts`) tested with natural-key replay and zero financial side effects. |
| **INCOME HTTP ADAPTER** | **READY (Checkpoint 7B.2)** | `/income/*` product endpoints (sources, entitlements, receipts, settlements, reference) complete, tested, same-origin guarded, and domain-authoritative. |
| **FINANCIAL HTTP PRODUCT SURFACE** | **READY (Checkpoint 7B.9)** | All financial HTTP adapters (7B.1–7B.9: transactions, ledger, income, credit-cards, people, rewards, campaigns, short-term-goals, midas, long-term, month-close, notifications, imports) complete, tested, and same-origin guarded. |
| **PRE-FRONTEND BACKEND CODE FREEZE** | **COMPLETE** | Checkpoints 7B.1–7B.9 verified with 185 suites and 2651 tests. Backend code frozen prior to frontend integration. |
| **LIVE R2 DRILL** | **BLOCKED — TEST BUCKET UNAVAILABLE** | Unit & mock tests green; live drill deferred. |
| **LIVE RESTORE DRILL** | **BLOCKED — DISPOSABLE DATABASE UNAVAILABLE** | Restore logic verified with empty-target checks. |
| **FINAL FRONTEND DOMAIN / WEBAUTHN ORIGIN** | **DEFERRED** | Awaiting production web frontend provisioning. |
| **FULL APPLICATION PRODUCTION CUTOVER** | **DEFERRED** | Deferred pending frontend domain & integration. |

The table above describes the backend before Budget Policy V3. Section 15 applies to MVP-1.

---

## 15. MVP-1 Release Prerequisites

Nothing in this section is done or authorized by a green CI. Each step needs the owner.

### Before the release

1. **Know the target.** Read (do not change) which migrations the target database has. Compare with `migrations/meta/_journal.json`.
2. **Back up, then restore the backup into an empty database** and compare the record counts. Use the restore tool and the migrations of the commit that made the backup: the tool refuses a backup with another schema. Keep that commit with the backup. `npm run test:pg:real` proves the procedure with synthetic data only.
3. **Rotate the credentials** that section 11 lists, after the target is known.
4. **Measure on a deployed Worker with a synthetic account**, never with real data. Local numbers of `scripts/capacity-profile.ts` (24 months, 1,440 purchases of which 240 are shared, one card, PostgreSQL on the same machine):

   | Read | Round trips | Processor time |
   | --- | --- | --- |
   | Cash flow | 44 | about 20 ms |
   | Suggestions | 44 | about 20 ms |
   | Month close | 34 | about 8 ms |

   The Workers Free plan gives 10 ms of processor time for a request. A local number is not the number of the Worker, but two reads are above this limit here. Do not release on the free plan before the deployed measurement is below the limit. The number of round trips does not grow with the history or with shared purchases. It grows with the number of cards and accounts. Each one costs the distance between the Worker and the database.
5. **HSTS** is not sent by the app. Decide it for the zone when the final domain is known.

### One release, in this order

The V3 budget, the reports and the month close read the same facts. Release the database, the Worker and the pages together:

1. Stop writes. Do not use the app, and remove the cron triggers of the deployed Worker, or do steps 2 and 3 between two full hours and not near 02:17 UTC. The Worker writes by itself each hour.
2. Apply all missing migrations up to `0100`, in order.
3. Deploy the Worker and the static files of the same commit.
4. Check `/health`, `/ready`, sign-in, and that `/` and `/income`, asked with `Accept: text/html`, send a `Content-Security-Policy` that starts with `default-src 'self'`. (An API answer has `'none'`; that is not this check.)
5. In the installed app, accept the update prompt, or close all its windows and open it again. Until then it shows the old pages.

Do not deploy this Worker on a database without `0100`: the income sources, the refunds and other V3 writes then fail. If the Worker must go back to the version before it, keep the migrated database; do not remove migrations. The version before does not know refunds and corrected income sources: it shows amounts without the refunds, and its backups omit the corrections without a warning. Do not use a backup from that time as the only copy. Test this combination with synthetic data before the release.

### After the release, by the owner

- Choose the cards that start a report. No card is chosen automatically, and no bank name is assumed.
- Enter the opening balance of each account first. Without it the figures are still shown, with the warning that an opening balance is missing, and they are wrong by that balance.
- For each card in use, enter the opening debt on the card page: the total debt at the start of the chosen day. Do not enter older purchases. Without it a statement can be larger than the recorded debt, and its payment is refused.
- Enter the financial context and the plan of the month. Until then the figures that need them say that they are not available.
- Months before the release have no reports. They are not made afterwards.
