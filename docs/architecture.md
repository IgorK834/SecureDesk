# Architecture

_Placeholder. To be written as the system takes shape (see the diagram in the root README)._

## Password hashing

All password hashing and verification goes through one module,
`apps/backend/src/server/auth/password-hasher.ts` (`hashPassword`, `verifyPassword`,
`needsRehash`, `getDummyHash`). Nothing else in the application hashes, compares or stores a
password.

### Algorithm and library

Passwords are stored only as **Argon2id** hashes, produced by the maintained
[`argon2`](https://www.npmjs.com/package/argon2) package (node-argon2 0.45.x, prebuilt binaries
around the reference Argon2 implementation). It is listed in `serverExternalPackages` so Next.js
loads the native module at runtime instead of bundling it.

Why an established library and not our own code: password hashing is exactly where home-made
cryptography fails (weak or missing salts, fast hashes, non-constant-time comparison, wrong
encoding). The library supplies the memory-hard function, the random salt, the encoding and the
comparison; this project only chooses parameters and validates input. No hashing primitive is
written by hand, and `crypto.createHash` is not used for passwords. Argon2id is the hybrid variant
of Argon2, the memory-hard winner of the Password Hashing Competition, and the first choice of the
OWASP Password Storage Cheat Sheet: it resists both GPU cracking (memory cost) and side-channel
attacks.

### Parameters

| Parameter   | Value                           | Where it comes from                        |
| ----------- | ------------------------------- | ------------------------------------------ |
| Variant     | Argon2id, version 19 (0x13)     | `ARGON2_OPTIONS.type`                      |
| Memory cost | 19456 KiB (19 MiB)              | OWASP minimum configuration for Argon2id   |
| Time cost   | 2 iterations                    | OWASP minimum configuration for Argon2id   |
| Parallelism | 1 lane                          | OWASP minimum configuration for Argon2id   |
| Salt        | 16 random bytes, new every hash | library default; the code never passes one |

The values are set explicitly in `ARGON2_OPTIONS`, never left to library defaults, so a change is
a visible diff. A test pins them.

**Measured** with `npm run bench:argon2 -- 30` on an Apple M4 Pro, Node 26.11.1 (30 runs after a
warm-up): `hashPassword` median 14.6 ms (mean 15.2, min 13.5, max 21.0); `verifyPassword` median
14.6 ms (mean 15.0, min 13.5, max 18.0).

That is a fast result: the OWASP values are a **minimum**, not a tuned target. Before deployment,
run the benchmark on the real hardware and raise `memoryCost` and/or `timeCost` as far as the
login latency budget allows, then update this table. Stored hashes keep working after a change:
each hash carries its own parameters, and `needsRehash(hash)` reports the ones made with weaker
settings so they can be upgraded after a successful login.

### Stored format

A PHC string, for example `$argon2id$v=19$m=19456,p=1,t=2$<salt>$<digest>`. The salt and the
parameters live inside the string, so no separate salt column exists. node-argon2 writes the
parameters alphabetically (`m`, `p`, `t`); this is the same set of values as the `m,t,p` order
used in the OWASP examples.

### Rules the module enforces

- **Input guards.** `hashPassword` rejects a non-string, an empty string and anything over 1024
  bytes with `InvalidPasswordInputError` before Argon2 runs, which bounds the CPU and memory one
  request can spend. The password is never trimmed or normalized, and the error never contains it.
- **Verification never throws.** `verifyPassword` returns `false` for a malformed, empty,
  SHA-256-style or non-Argon2id stored hash (the library alone would accept argon2i/argon2d
  hashes and throws on garbage), and for an unusable candidate.
- **Unknown users cost the same.** `getDummyHash()` is a real Argon2id hash of a random value, so
  the login flow can verify against it and spend the same time whether or not the account exists.
- **No logging.** Passwords and hashes are never logged.

## Login and sessions

`POST /api/auth/login` (`apps/backend/src/app/api/auth/login/route.ts`, logic in
`server/auth/login-service.ts`). The strict JSON body contains `login`, `password` and the optional
Module 2 fields `captcha`, `website` and `formToken`; any other `Content-Type` is refused, because a
cross-site HTML form can send `text/plain` without a CORS preflight and could otherwise sign a
victim into the attacker's account (login CSRF).

### Flow

1. The body is validated (strict schema; the login is trimmed and at most 64 characters, the
   password is at most 1024 characters and is **never** trimmed or normalized).
2. `login-guard.ts` runs the fixed defence pipeline below and atomically reserves the one allowed
   credential verification. A refusal before the reservation performs no Argon2 work.
3. The account is looked up by normalized login, ignoring soft-deleted accounts.
4. **Exactly one** Argon2id verification happens for a reserved attempt, against the stored hash or, for an unknown
   login, against `getDummyHash()`, so response time does not show whether the login exists.
   `getDummyHash()` is asked for on every attempt, known login or not: the first call in a process
   computes it, and that extra hash must not be paid only by unknown logins.
5. A blocked account, a wrong password, an unknown or deleted login and an expired temporary
   password all resolve the reservation as `FAILED` and give the same 401 until the threshold is
   crossed. A valid credential resolves it as `SUCCESS`, resetting the account counter.
6. The session stage is chosen: `INITIAL_PASSWORD_CHANGE` while `must_change_password` is set,
   otherwise `PASSWORD_EXPIRED` if `password_max_age_days` is set and exceeded, otherwise
   `TOTP_CHALLENGE` when TOTP is enabled, or `FULLY_AUTHENTICATED` when no second factor is due.
7. A brand-new session is created; a session cookie the request already carried is revoked in the
   same transaction (prevents session fixation).

A temporary password is refused from the instant `temporary_password_expires_at <= now`. A NULL
expiry means no deadline (the seeded ADMIN's bootstrap password, see
[database-schema.md](database-schema.md#seeding)). If password expiry is enabled and an account has
no `password_changed_at`, it counts as expired.

### Responses

| Status | `error.code`               | When                                                               |
| ------ | -------------------------- | ------------------------------------------------------------------ |
| 200    | (none)                     | Valid credentials; sets the session cookie                         |
| 400    | `VALIDATION_ERROR`         | Invalid JSON, wrong type, or a missing/extra/oversized field       |
| 401    | `AUTH_INVALID_CREDENTIALS` | Every credential failure; byte-identical body and headers          |
| 413    | `PAYLOAD_TOO_LARGE`        | The body is over 16,384 bytes                                      |
| 415    | `UNSUPPORTED_MEDIA_TYPE`   | The media type is not `application/json`                           |
| 429    | `AUTH_ACCOUNT_LOCKED`      | Login threshold crossed; numeric/ISO details and `Retry-After`     |
| 429    | `AUTH_IP_BLOCKED`          | Address window exhausted; numeric details and `Retry-After`        |
| 400    | `CAPTCHA_REQUIRED`         | CAPTCHA proof is absent                                            |
| 403    | `CAPTCHA_FAILED`           | CAPTCHA proof is invalid, expired or replayed                      |
| 503    | `CAPTCHA_UNAVAILABLE`      | CAPTCHA provider cannot verify; authentication fails closed        |
| 500    | `INTERNAL_ERROR`           | Anything unexpected; nothing about the cause is returned or logged |

Every response is `Cache-Control: no-store`. Logging is limited to an event name and a request id
(`server/security/log-event.ts`, filtered by `redact.ts`); request bodies, passwords, hashes,
tokens and error messages (which can embed query parameters) are never logged.

### Login defence pipeline and lockout contract

The order is fixed and stops at the first refusal: **honeypot → IP block → CAPTCHA → honeytoken →
account lock → credential verification**. The CAPTCHA stage resolves its provider on the server;
login uses the internal reverse-string provider by default, while both password-change routes use
Turnstile. Switching `CAPTCHA_LOGIN_PROVIDER` changes no login-service code. CAPTCHA verification
runs before account lookup, account-lock reservation, password verification or password-policy
work; honeypot and honeytoken remain explicit pipeline stages rather than hidden hooks.

The internal provider generates six unambiguous random characters, asks the user to type them in
reverse order, and stores only an HMAC-SHA256 of the expected answer bound to the challenge id.
Glyphs are rendered as paths from the bundled OFL-licensed Atkinson Hyperlegible font; neither the
SVG nor the database contains the source text. An atomic update consumes a challenge before the
answer comparison, so a right or wrong first answer burns it. Challenges expire after 120 seconds,
are bound to the form purpose and address, and expired rows are purged as new challenges are
issued. This coursework mechanism is weak against OCR and is not suitable as the sole production
bot defence.

An image CAPTCHA also needs an alternative modality for users who cannot perceive the image. This
implementation does not pretend that an `alt` string containing the answer is accessible; a
deployment must offer an accessible provider such as Turnstile as the alternative path.

The IP stage derives its block from append-only `login_attempts`, before CAPTCHA work. It counts
`PENDING` and `FAILED` rows of every kind for one `ip_key` in the 15-minute window, but only after
the newest IP-level `CLEARED` marker. With the default limit 20, the first 20 failures are admitted
and the 21st request receives `429 AUTH_IP_BLOCKED`; rows survive process restarts. A refusal emits
the aggregated `LOGIN_IP_BLOCKED` event. CAPTCHA failures and honeypot hits use the same
`recordIpFailure` insertion point. A failed credential that reaches eight distinct normalized
logins for the address emits `PASSWORD_SPRAYING_SUSPECTED` once per five-minute event bucket.

The login form also contains a text input named `website` inside an `aria-hidden` wrapper. It is
positioned off-screen, has `tabindex="-1"` and `autocomplete="off"`, and is neither hidden by input
type nor `display:none`. A non-empty value stops at the first pipeline stage: the server performs
one dummy Argon2 verification, adds only an address-level `HONEYPOT` failure and the aggregated
`HONEYPOT_TRIGGERED` event, and returns the ordinary invalid-credentials response. CAPTCHA and
account counters are not consulted. The empty value is included in the normal Angular request so
the server behavior is exercised by every browser journey.

The field name was kept as `website`, the assignment's conventional form-filler bait. Component
and Chromium end-to-end tests prove that it is absent from the accessibility tree, skipped by Tab,
left empty by the normal login journey and not `display:none`. Native profile/password-manager
autofill is intentionally a manual release check because CI browsers have no saved user profile:

| Autofill client           | Result                                                           |
| ------------------------- | ---------------------------------------------------------------- |
| Chrome profile autofill   | Pending manual run with a disposable profile                     |
| Firefox profile autofill  | Pending manual run with a disposable profile                     |
| Safari profile autofill   | Pending manual run with a disposable profile                     |
| Deployed password manager | Pending; record product/version and use a disposable vault entry |

For each pass, save only disposable SecureDesk credentials, load `/login`, invoke autofill, and
confirm `document.querySelector('#website').value === ''` before submitting. A product/version that
fills the field blocks release until the bait name or markup is changed and the matrix is rerun.

The account-lock stage uses append-only `login_attempts` rows. Its `BEGIN IMMEDIATE` transaction
counts recent `PENDING` and `FAILED` credential rows after the last `SUCCESS` or `CLEARED` marker,
then inserts a reservation. This makes the administrator's `maxFailedLoginAttempts` setting
persistent and prevents a parallel burst from starting more than that many Argon2 verifications.
Only resolved failures cross the threshold. The N-th failure and every request during the next 15
minutes receive `429 AUTH_ACCOUNT_LOCKED`; a correct password is not verified while locked and
does not extend the end. At exactly 15 minutes a new attempt may be reserved. The transition emits
one `ACCOUNT_LOCKED` security event and never changes `users.is_blocked`. Local recovery appends a
`CLEARED` marker with `npm run admin:unlock -- ADMIN`.

The 429 body contains only fixed fields:

```json
{
  "error": {
    "code": "AUTH_ACCOUNT_LOCKED",
    "message": "Konto jest tymczasowo zablokowane po zbyt wielu nieudanych próbach logowania",
    "details": { "lockedUntil": "2026-03-10T12:15:00.000Z", "retryAfterSeconds": 900 }
  }
}
```

`Retry-After` carries the same whole-second duration. `AUTH_IP_BLOCKED` has only
`details.retryAfterSeconds`. CAPTCHA refusals have no details. `RATE_LIMITED` remains the contract
for TOTP and public CAPTCHA endpoints, not for login.

### Client address

Every per-address limit is only as good as the address it keys on, so `getClientIp()` in
`server/security/rate-limiter.ts` delegates to `server/security/client-ip.ts`
(`resolveClientIp()` returns `{ raw, key }`):

- Without `TRUST_PROXY=true` the forwarding headers are ignored entirely and every request gets the
  fixed key `unknown`. In production the server logs a start-up warning for this
  (`src/instrumentation.ts`), because all clients then share one bucket.
- With `TRUST_PROXY=true` the address is the entry `TRUSTED_PROXY_HOPS` places from the **right** of
  `X-Forwarded-For` (default 1), never the leftmost one: the left part is written by the client, the
  right end by our own proxy. `X-Forwarded-For: 1.2.3.4, 198.51.100.7` with one hop is
  `198.51.100.7`, and rotating the forged left part never changes the key. A value that is not a
  valid IP (`net.isIP`; ports, brackets, zone ids and names are refused), a missing header or one
  with fewer entries than hops gives `unknown`; nothing throws.
- IPv4-mapped IPv6 (`::ffff:203.0.113.5`) is the same address as its IPv4 form. The `key` of an IPv6
  address is its /64 prefix (`2001:db8:1:2::/64`), so a client cannot rotate through the addresses of
  its own subnet; `raw` keeps the full normalized address.

**Deployment rule:** the edge reverse proxy must **overwrite** `X-Forwarded-For` with the address
it saw, not append to what the client sent. Each further trusted proxy in a chain appends, and
`TRUSTED_PROXY_HOPS` is the number of such proxies. Reaching the backend directly (without the
proxy) while `TRUST_PROXY=true` lets a client choose its own address. In development the Angular
dev-server proxy sets `xfwd: true` (`apps/frontend/proxy.conf.json`) and `.env.example` sets
`TRUST_PROXY=true`, `TRUSTED_PROXY_HOPS=1`, so local per-IP tests see a real address.

**NAT/shared-address trade-off:** an IP key identifies an address, not a person. Offices, schools,
carrier-grade NATs and privacy relays can put many legitimate users in one bucket, so one noisy
client can temporarily block everyone behind that address. Raising `ipFailedAttemptLimit` reduces
that denial-of-service risk but gives password spraying more room. The separate per-login lock and
the spraying signal remain necessary; the address limit must not be treated as identity proof.
Administrators can inspect and clear live address blocks, and the clear is audited.

## CSRF protection

SameSite is defence in depth, not the CSRF protocol. On login and every session rotation the
server sets `XSRF-TOKEN = base64url(HMAC-SHA256(CSRF_SECRET, session.id))`, with `Secure`,
`SameSite=Lax` and `Path=/`. It is deliberately not HttpOnly: Angular reads it and sends the value
as `X-XSRF-TOKEN`. The session cookie remains HttpOnly and is never exposed to Angular.

For every `POST`, `PUT`, `PATCH` and `DELETE`, `defineRoute` requires `Origin` (or the `Referer`
origin as a fallback) to equal `APP_ORIGIN`. An authenticated request must also carry the correct
session-bound XSRF header; comparison uses `crypto.timingSafeEqual`. These checks run after
authentication and authorization but before session activity is recorded or a handler runs. The
public login route has no session-bound token yet, so it requires the same-origin check and a JSON
media type; a cross-origin simple HTML form cannot drive it.

## Sessions

Opaque, server-side and revocable. A session is a row in `sessions`; the browser only holds a
random token that points at it. Code: `server/auth/session-service.ts` (rules),
`server/auth/cookie.ts` (cookie), `server/auth/guards.ts` (what a route calls).

### Token and cookie

The token is 32 bytes from `crypto.randomBytes`, base64url, always 43 characters. Only its SHA-256
digest is stored (`sessions.token_hash`), so a copy of the database cannot be replayed as a cookie
and the token never appears in the database file, its write-ahead log, a log line or a response
body. It travels only in the cookie:

| Attribute | Value                                                                                |
| --------- | ------------------------------------------------------------------------------------ |
| Name      | `__Host-sd_session` over HTTPS, `sd_session` when `COOKIE_SECURE=false` (dev only)   |
| HttpOnly  | always: page scripts cannot read it                                                  |
| Secure    | unless `COOKIE_SECURE` is exactly `false`, so a missing or mistyped value fails safe |
| SameSite  | `Lax`                                                                                |
| Path      | `/`; no `Domain`, so it is host-only                                                 |
| Expires   | the session's absolute end; logout sends `Max-Age=0`                                 |

The `__Host-` prefix makes browsers insist on Secure, `Path=/` and no `Domain`, and prevents a
sibling subdomain from planting a cookie of that name. Over HTTPS the plain name is therefore
ignored. The Angular app never sees the token and must not copy it anywhere:
`tests/no-token-in-browser-storage.test.ts` fails if the frontend source uses `localStorage`,
`sessionStorage`, `indexedDB` or `document.cookie`.

### Lifetime

| Rule     | Value                                                                                |
| -------- | ------------------------------------------------------------------------------------ |
| Absolute | 12 hours from login however active the session is (`SESSION_ABSOLUTE_LIFETIME_MS`)   |
| Idle     | `security_settings.session_idle_timeout_minutes` (default 15), read on every request |

Both limits are inclusive: a session is dead from exactly 12 hours, or exactly the idle timeout,
after the reference time. The idle timeout is read from the database on every request, so an
administrator's change applies to sessions that are already open. A session found expired, or
belonging to a blocked or deleted user, is **revoked on the spot**, so it cannot come back to life
when the user is unblocked or the timeout is raised.

Inactivity runs from the last request that was **admitted**: authenticated, in an allowed stage and
holding any required permission. A refused request never extends a session, so an old cookie
cannot be kept alive by hammering an endpoint it may not use. Every admitted request counts,
including `GET /api/auth/me`: the Angular app calls it once at start-up and must not poll it.

### Route wrapper

Every API route is built with `defineRoute` (`server/http/route-handler.ts`), which does the
checks in one place so a handler cannot forget one. `auth` is required: a route that does not say who
may call it does not compile, and a route open to everyone must say `auth: 'public'`.

```ts
export const GET = defineRoute({
  name: 'users.list', // the event prefix in logs
  auth: { stages: ['FULLY_AUTHENTICATED'], permission: PERMISSIONS.USERS_READ },
  query: ListUsersQuery, // optional; `body` and `params` work the same way
  handler: ({ session, query }) => NextResponse.json(/* ... */),
});
```

A request stops at the first step that refuses it:

| #   | Step             | Refusal                                                                       |
| --- | ---------------- | ----------------------------------------------------------------------------- |
| 1   | Headers          | `413` above 16,384 bytes; `415` if a route with a body is not JSON            |
| 2   | Session          | `401 AUTH_REQUIRED`                                                           |
| 3   | Stage            | `403 AUTH_PASSWORD_CHANGE_REQUIRED`, `AUTH_TOTP_REQUIRED` or `AUTH_FORBIDDEN` |
| 4   | Permission       | `403 AUTH_FORBIDDEN`                                                          |
| 5   | CSRF check       | `403 CSRF_ORIGIN_MISMATCH` or `CSRF_TOKEN_INVALID`                            |
| 6   | Session activity | none: the idle timer restarts only now, for an admitted request               |
| 7   | Validation       | `400 VALIDATION_ERROR` for params, query and body (strict Zod schemas)        |
| 8   | Handler          | whatever it returns, or throws                                                |
| 9   | Error mapping    | an `ApiError` becomes its envelope; anything else becomes a generic `500`     |

- **Cheap checks first.** The headers are looked at before the database, so an oversized or
  mistyped request costs nothing. The body is read only after authorization, and in chunks: a
  request without a `Content-Length` (chunked upload) is cut off at 16,384 bytes as well.
- **Permissions are read on every request** (`resolveSession` joins `role_permissions`), so
  removing one from a role applies to the next request, without a new login. A code that is not in
  `PERMISSIONS` is never granted, even if a database row says so. A list of codes means _any of_.
- **Errors** share one envelope, `{ "error": { "code", "message" } }`, never cached, built in
  `server/http/errors.ts`: `UnauthorizedError` 401, `ForbiddenError` and
  `PasswordChangeRequiredError` 403, `ValidationError` 400, `NotFoundError` 404, `ConflictError` 409.
  Domain refusals use an `ApiError` with their own code, such as `409 LOGIN_ALREADY_EXISTS` and
  `409 PROTECTED_ACCOUNT` (see [User administration](#user-administration)).
  An unexpected error (a SQL failure included) is logged as an event name and a request id only,
  and answered with `500 INTERNAL_ERROR`: no stack, query or path leaves the server.
- **A guardrail, not a convention.** `tests/route-guard-conformance.test.ts` imports every
  `app/api/**/route.ts` and fails when an exported method was not built with `defineRoute`, when an
  `/api/admin/**` route names no permission, or when a route is `public` but is not on the allowlist
  (`/api/health`, `/api/auth/login`). `tests/admin-routes-authz.test.ts` then proves 401 for an
  anonymous caller and 403 for a Manager, Employee and Guest on every `/api/admin/**` route.

The wrapper calls `requireStage` (`server/auth/guards.ts`), which returns the session, the user and
the role's permissions. Its refusals:

| Status | `error.code`                    | When                                                                               |
| ------ | ------------------------------- | ---------------------------------------------------------------------------------- |
| 401    | `AUTH_REQUIRED`                 | No cookie, malformed, unknown, revoked or expired: one byte-identical body         |
| 403    | `AUTH_PASSWORD_CHANGE_REQUIRED` | A session that still owes a password change calls anything not open to it          |
| 403    | `AUTH_TOTP_REQUIRED`            | The password succeeded, but the TOTP challenge is not complete                     |
| 403    | `AUTH_FORBIDDEN`                | The role lacks the permission, or a full session calls a restricted-stage endpoint |

### Endpoints

- `GET /api/auth/me`: open to every stage. Returns `{ user, authStage, mustChangePassword,
permissions, passwordPolicy, totpEnabled }` (`user` is the same five fields as the login response).
  `mustChangePassword` is the account flag, as in the login response; clients should decide from
  `authStage`, which also covers an expired password. `passwordPolicy` is `{ minPasswordLength,
rejectPersonalDataInPassword }`, the current values from the security settings, read on every call.
  A session that still has to change its password gets it too, because the screen that forces the
  change needs the hint and the session can reach no other endpoint. The other two settings (password
  expiry, idle timeout) are not part of it.
- `POST /api/auth/logout`: open to every stage, so a user who must change the password can still
  sign out. Revokes the caller's session only (other devices stay signed in), clears the cookie and
  answers `204`. Without a valid session it answers `401`, not a silent success.

### Operations for other tasks

`revokeAllForUser(db, userId, { exceptSessionId? })` ends every live session (use it on password
change, block, delete and administrator reset). `rotateSession(db, session, stage)` replaces a
session with a fresh token and a new stage in one transaction (use it when privileges change, for
example after the forced password change). Login itself revokes a token the request already carried
(session fixation).

## Optional TOTP two-factor authentication

TOTP is an extra-credit layer implemented with `otplib` 13.x; the application does not implement
RFC 6238 itself. Enrollment generates a random Base32 secret and returns its `otpauth://` URI only
from `POST /api/auth/totp/enroll`. Angular renders that URI as a QR code with `qrcode`, clears the
QR and confirmation form on cancel, success and component destruction, and never puts the URI in a
URL, router state, storage or a log.

The database stores only an AES-256-GCM envelope in `users.totp_secret_encrypted`: version, random
96-bit IV, authentication tag and ciphertext in base64url. `TOTP_ENCRYPTION_KEY` is an independent
32-byte base64 environment secret. A missing or wrong-length key fails closed; tampering makes GCM
authentication fail. The plaintext secret is decrypted only for verification and is never included
in logs or responses after the enrollment response.

Enrollment is enabled only after a valid six-digit confirmation. Login with a correct password for
an enabled account creates a restricted `TOTP_CHALLENGE` session, not a full session. That stage may
call only `/api/auth/me`, logout and `POST /api/auth/totp/challenge`; every other protected route
returns `403 AUTH_TOTP_REQUIRED`. A valid code rotates the session to `FULLY_AUTHENTICATED`.
Password changes also return to the challenge stage when TOTP is enabled, so rotating the password
cannot bypass the second factor.

Verification accepts the current 30-second step with at most one step of clock drift. The matched
step is stored in `totp_last_used_step`, and `otplib` receives it as an exclusive lower bound;
therefore an accepted code cannot be replayed even while its time window is still open. Five failed
codes per restricted session are allowed in 15 minutes; the sixth receives `429`. This limiter is
process-local, with the same scaling limitation as login throttling.

Disabling TOTP requires both the current password and a fresh code. Administrator recovery uses the
separate `users:reset-totp` permission, clears the encrypted secret and revokes every session of the
target. The operator must complete an out-of-band proof-of-identity procedure described in the
threat model before using it; possession of an administrator session alone is not treated as proof
that the requester owns the target account.

## User administration

`app/api/admin/users/**`, Administrator only. Every endpoint is `FULLY_AUTHENTICATED` plus one
permission, so a Manager, Employee or Guest gets `403` and an anonymous caller `401`.

| Endpoint                                    | Permission             | Answer                                                                               |
| ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------ |
| `GET /api/admin/users`                      | `users:read`           | `200 { items, page, pageSize, total }`                                               |
| `POST /api/admin/users`                     | `users:create`         | `201 { user, temporaryPassword: { value, expiresAt } }`                              |
| `GET /api/admin/users/[id]`                 | `users:read`           | `200` the account (`404` if missing or soft-deleted)                                 |
| `PATCH /api/admin/users/[id]`               | `users:update`         | `200` the updated account                                                            |
| `DELETE /api/admin/users/[id]`              | `users:delete`         | `204`, also when it was already deleted                                              |
| `POST /api/admin/users/[id]/block`          | `users:block`          | `200` the account, also when it was already blocked                                  |
| `POST /api/admin/users/[id]/unblock`        | `users:block`          | `200` the account, also when it was not blocked                                      |
| `POST /api/admin/users/[id]/reset-password` | `users:reset-password` | `200 { temporaryPassword: { value, expiresAt } }` (`404` if missing or soft-deleted) |
| `POST /api/admin/users/[id]/reset-totp`     | `users:reset-totp`     | `204`; clears TOTP and revokes the target's sessions after identity verification     |
| `POST /api/admin/users/[id]/unlock`         | `users:unlock`         | `200` the account; appends a login-level `CLEARED` marker                            |
| `GET /api/admin/ip-blocks`                  | `ip-blocks:read`       | `200 { items }` with active address blocks                                           |
| `DELETE /api/admin/ip-blocks/[ipKey]`       | `ip-blocks:clear`      | `204`; appends an IP-level `CLEARED` marker                                          |

- **Strict allowlists both ways.** Responses are built by `toAdminUserDto` from named columns
  (the query never loads `password_hash`); request bodies and queries are strict Zod schemas
  (`server/users/schemas.ts`), so naming `passwordHash`, `isBlocked`, `login`, `role_id` or any
  other key is a `400`, never silently ignored. The role is written as the upper-case role id
  (`EMPLOYEE`); `ADMINISTRATOR` cannot be assigned through the API.
- **List.** Query: `q` (login, first name, last name; at most 64 characters), `role`, `status`,
  `page` (from 1) and `pageSize` (default 20, at most 100; a larger value is refused, not
  clamped). Ordered by login. `%`, `_` and `\` in `q` are escaped (`LIKE ... ESCAPE '\'`), so they
  match themselves. SQLite's `LIKE` ignores case for ASCII letters only: the login is compared in
  its normalized form (`normalizeLogin`), but a name containing, say, `Ł` is matched by `Ł`, not `ł`.
  Soft-deleted accounts are in no list, count or lookup.
- **Status.** `blocked` is `is_blocked`; `locked` is a live failed-login lock; `pending` is neither
  and still owes the first password change (`must_change_password`); `active` is none of those.
  Administrative blocking takes precedence if states overlap. The UI adds an "expired temporary
  password" hint when `temporaryPasswordExpiresAt` is in the past.
- **Create.** The temporary password is issued and hashed first (hashing is asynchronous, a
  better-sqlite3 transaction is not) and the row is then written by one `INSERT`, atomic by
  itself: there is never an account without its credential. A login that exists in any spelling is
  `409 LOGIN_ALREADY_EXISTS`. The plaintext appears only in the `201` response (`no-store`).
- **Block, unblock, delete** (`server/users/account-service.ts`) each run in one transaction and
  call `revokeAllForUser`, so a blocked or deleted account loses every session at once. Repeating
  any of them succeeds. A repeated delete keeps the time of the first one. Unblocking restores
  login eligibility only: revoked sessions stay revoked and the password state is untouched, so an
  account reset while blocked stays blocked until it is unblocked explicitly. A soft-deleted
  account keeps its row and its reserved login, so tickets, history and sessions stay valid.
- **Reset password** (`resetPassword` in `server/users/account-service.ts`). The body is the empty
  JSON object `{}`: the schema is strict, so a password in the body is a `400`, and a bodyless or
  form post is a `400` too (the route requires `application/json`), which also keeps a plain
  cross-site form from triggering it until SD-27. The temporary credential is issued and hashed
  first, as in create, so its 12 hours count from the call. One `BEGIN IMMEDIATE` transaction then
  loads the account (`404` if missing or soft-deleted), files the hash being replaced in the
  password history when it is a regular password (`must_change_password = 0`; a temporary
  password is never filed) through `rememberPasswordHash`, the helper `changePassword` uses too,
  applies the credential and revokes every session of the account: all of it or none of it.
  `is_blocked` and `deleted_at` are not touched, so resetting a blocked account does not unblock
  it. The answer is `no-store`; the plaintext is in that body only, never in a log or a table.
  Afterwards the user's old password no longer signs in, the previous regular password cannot be
  chosen again, and the temporary one must be replaced through `change-initial-password`.
- **Unlock and address clear.** Both actions append a `CLEARED` marker instead of deleting attempt
  history. Unlock is idempotent and returns `lockedUntil: null`; the next login starts at zero.
  They emit `ACCOUNT_UNLOCKED_BY_ADMIN` and `IP_BLOCK_CLEARED_BY_ADMIN` with the acting admin id.
- **Resetting the permanent `ADMIN` account is allowed**, like any other (a decision, not an
  oversight; the alternative was `409 PROTECTED_ACCOUNT`). Only ADMIN can do it, so it ends ADMIN's
  own session, and the new password lapses after 12 hours like every reset password. Two
  consequences follow. **Lockout:** the password is shown once; if it is lost, or lapses unused,
  no other account can reset ADMIN, and there is no in-app recovery (a development database is
  rebuilt on a fresh PostgreSQL instance, as in [database-schema.md](database-schema.md#admin-does-not-lapse-after-12-hours)).
  **Takeover:** a stolen ADMIN session can reset the password and then, because the forced change
  asks for no current password, choose a new one, without ever knowing the old one; every other
  session is revoked in the process. The confirmation dialog warns about the first.
- **The permanent `ADMIN` account** (`login_normalized = 'admin'`) cannot be blocked, deleted or
  given another role, and nobody else can be given the Administrator role: `409
PROTECTED_ACCOUNT` (`assertNotProtectedAccount`). The service checks first so the client gets a
  proper error; the triggers in migration `0001` refuse the same changes if a bug ever gets past it.
- **Screens** (`apps/frontend/.../features/admin-users`, typed client `core/http/admin-api.service.ts`):
  the list at `/admin/users`, the account at `/admin/users/:id` (edit, reset password, block,
  unblock, unlock, delete) and `/admin/users/new`, plus `/admin/ip-blocks` for live address blocks.
  Which buttons appear follows `AuthService.has()` and the
  Block and Delete buttons are disabled for the `ADMIN` login with the reason as a tooltip; both
  are only a convenience, the server answers every call (`403`, `404`, `409` are shown as
  messages). Reset password stays available for `ADMIN`. Reset, block, unblock and delete ask first
  through `ConfirmDialogComponent` and state the consequence (a blocked account is told it stays
  blocked, `ADMIN` that nobody else can reset it). The temporary password, after a create or a
  reset, goes straight to `TemporaryPasswordDialogComponent`: it is shown once, Escape does not
  close it, it is removed from the page when closed, and it is never stored, logged, put in the
  URL or in router state. After a reset the page shows the account as awaiting its first password
  change with the new deadline (patched locally from the answer: `Last changed` is not refreshed
  until the page is loaded again).
  These components use `@Input`, `@Output` and `@ViewChild`, not `input()`, `output()` and
  `viewChild()`: the root Vitest run that gates coverage has no Angular compiler plugin, and
  without it the initializer functions are not recognized.
- **Cross-site requests.** Every state-changing administrator route passes through the shared
  origin and session-bound XSRF checks before any mutation or activity update.

## Temporary passwords (variant 2)

`server/auth/temporary-password.ts`. Account creation, administrator reset and the seed all issue
credentials through it.

- **Shape.** Exactly 16 characters from letters, digits and `!@#$%^&*()-_=+[]{}?`, with at least
  one of each group: one guaranteed character per group, the rest from the combined pool, then a
  Fisher-Yates shuffle, everything via `crypto.randomInt` (a CSPRNG, free of modulo bias). The
  guaranteed characters therefore do not sit at fixed positions.
- **Lifetime.** Valid for exactly 12 hours from issue: usable at +11 h 59 min 59.999 s, expired from
  exactly +12 h (`isTemporaryPasswordExpired`). The time is read before hashing, so slow hashing can
  only shorten the window.
- **One time, never stored.** `issueTemporaryCredential(clock)` returns `{ plaintext, hash,
expiresAt }`. The plaintext is shown once to the administrator in a `Cache-Control: no-store`
  response and never logged, stored, put in a URL or sent to analytics; only the Argon2id hash is
  kept, so another administrator cannot read it back later.
- **Applying it.** `applyTemporaryCredential(tx, userId, credential)` sets `password_hash`,
  `must_change_password = 1`, `temporary_password_expires_at` and `updated_at`, and throws if the
  user does not exist. It does not end the user's sessions: a caller resetting an existing account
  should call `revokeAllForUser` in the same transaction, as `resetPassword` does.
- **Randomness is enforced.** ESLint bans `Math.random` under `apps/backend/src/server/**`;
  `tests/eslint-no-math-random.test.ts` fails if that rule is removed or narrowed.
- **Testing time.** `tests/helpers/fake-clock.ts` provides a `FakeClock` that tests install
  (`setClockForTests`) and move with `advance()` / `set()`, so expiry boundaries are exact.

## Password policy (variant 2)

`server/auth/password-policy.ts`: `validateNewPassword(password, user, settings)` is the one pure
function (no I/O) that decides whether a password a user chose is acceptable. Every flow that sets
one goes through it on the server (`password-service.ts`), so a client that skips the Angular
validation is refused all the same. It returns the list of violated rules, in a fixed order; an
empty list means acceptable.

| Violation                                                       | Rule                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `TOO_SHORT`                                                     | fewer than `max(12, security_settings.min_password_length)` characters                            |
| `TOO_LONG`                                                      | more than 128 characters                                                                          |
| `CONTAINS_LOGIN` / `CONTAINS_FIRST_NAME` / `CONTAINS_LAST_NAME` | only when `reject_personal_data_in_password` is on: the password contains that value, in any case |
| `COMMON_PASSWORD`                                               | the password is one of the entries in `banned-passwords.ts`                                       |

- **Length counts Unicode code points** (`Array.from(password).length`), not UTF-16 units or
  grapheme clusters: 12 emoji are 12 characters. The upper bound is 128 code points, which is at
  most 512 bytes in UTF-8, so one request cannot make the server hash an arbitrarily long input
  and the hasher's 1024-byte limit is never reached. Spaces and any Unicode character are allowed;
  the password is never trimmed.
- **Comparison form.** Personal-data and banned-list checks compare `s.normalize('NFKC').toLowerCase()`
  of both sides, so full-width letters and composed/decomposed accents match and letter case does
  not matter. **Diacritics are not stripped**: the first name `Zoe` is not found inside `Zoë`. With
  the first name `Anna`, `MyANNApassword2026!` is rejected. A profile value that is empty (or only
  whitespace) is skipped, otherwise every password would match it.
- **No composition rules.** There is no upper/lower-case, digit or symbol requirement for
  user-chosen passwords (NIST SP 800-63B advises against them). The 16-character mix of letters,
  digits and specials belongs to the temporary-password generator only.
- **Banned list.** `banned-passwords.ts` holds a few dozen very common passwords of at least 12
  characters, matched as a whole (not as a substring) after the same normalization. It is local:
  no breach-database API is called.
- **API mapping.** A violation becomes `400 PASSWORD_POLICY_VIOLATION` with
  `error.details.violations` listing the codes above. The message is one generic text for every
  violation and never contains profile data; the client turns the codes into specific wording.

The settings come from `readSecuritySettings(db)`. Editing them is described under
[Security settings](#security-settings).

## Changing passwords

Two endpoints replace a password; both live in `server/auth/password-service.ts`.

| Endpoint                                 | Admits (`requireStage`)                   | Body                                                   |
| ---------------------------------------- | ----------------------------------------- | ------------------------------------------------------ |
| `POST /api/auth/change-initial-password` | `INITIAL_PASSWORD_CHANGE` only            | `{ newPassword, confirmNewPassword }`                  |
| `POST /api/auth/change-password`         | `FULLY_AUTHENTICATED`, `PASSWORD_EXPIRED` | `{ currentPassword, newPassword, confirmNewPassword }` |

The body is strict JSON (`application/json` only) and is read only after the session is admitted.
Success is `200 { user, authStage: "FULLY_AUTHENTICATED" }` with a **new** session cookie.

**The restriction is in the session, not in Angular routing.** A session in `INITIAL_PASSWORD_CHANGE`
or `PASSWORD_EXPIRED` is refused by every endpoint whose guard does not list its stage, with `403
AUTH_PASSWORD_CHANGE_REQUIRED`. Business endpoints list only `FULLY_AUTHENTICATED`; only `GET
/api/auth/me`, `POST /api/auth/logout`, the endpoint of that stage (and, for an expired password,
`change-password`) admit a restricted session. Because `defineRoute` makes the `auth.stages` list
mandatory, a route cannot skip this check by accident.

- **One transaction, `BEGIN IMMEDIATE`.** The new hash (made before the transaction, because hashing
  is asynchronous and a transaction is synchronous), the history update, the revocation of all of the
  user's sessions and the new session succeed or fail together.
- **Concurrent requests.** The `UPDATE` is guarded by the hash that was checked (and, for the initial
  change, by `must_change_password = 1`); when it matches no row, the request gets `409
PASSWORD_CHANGE_ALREADY_COMPLETED` and nothing is written. Two simultaneous requests with the
  same session therefore produce exactly one `200` and one `409`.
- **History.** `password_history` holds hashes of earlier _regular_ passwords. `assertNotReused`
  verifies a candidate against the current hash and the five newest entries (`ORDER BY created_at DESC,
id DESC LIMIT 5`; salts differ, so hashes cannot be compared). On an ordinary change the old hash
  is added and the history is cut back to five rows in the same transaction
  (`rememberPasswordHash`, which the administrator reset uses as well). A temporary password
  is never recorded, and it is refused as a new password because it is the current hash.
- **Temporary-password deadline.** `changeInitialPassword` checks the 12-hour expiry again (a NULL
  expiry means no deadline); an expired one revokes the session and answers `401
AUTH_TEMPORARY_PASSWORD_EXPIRED`.

| Status | `error.code`                        | When                                                                                                               |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 400    | `VALIDATION_ERROR`                  | Wrong shape; or the two new passwords differ (`details.fieldErrors.confirmNewPassword` = `PASSWORDS_DO_NOT_MATCH`) |
| 400    | `CURRENT_PASSWORD_INCORRECT`        | `change-password` only; refused before anything is written                                                         |
| 400    | `PASSWORD_POLICY_VIOLATION`         | see [Password policy](#password-policy-variant-2)                                                                  |
| 400    | `PASSWORD_REUSED`                   | equal to the current password or one of the five previous regular ones                                             |
| 401    | `AUTH_TEMPORARY_PASSWORD_EXPIRED`   | `change-initial-password` after the 12-hour deadline; the session is revoked                                       |
| 409    | `PASSWORD_CHANGE_ALREADY_COMPLETED` | the credential changed while the request was running                                                               |
| 429    | `AUTH_PASSWORD_CHANGE_LOCKED`       | five wrong current passwords; all sessions revoked and further tries refused for 15 minutes                        |

Both endpoints pass through the shared origin and session-bound XSRF checks. Login throttling is
separate from current-password validation. Ordinary `change-password` reserves persistent
`PASSWORD_CHANGE` attempts after CAPTCHA and before Argon2 verification. Its N-th failure revokes
all of the user's sessions and emits `CHANGE_PASSWORD_BRUTE_FORCE`; the refusal remains active for
15 minutes even if a new session submits the correct current password. These rows never contribute
to the login-level account lock, while the password policy, history and old credential remain
authoritative server-side checks inside the password-change transaction.

## Security settings

`app/api/admin/security-settings/route.ts`, Administrator only: `FULLY_AUTHENTICATED` plus one
permission, so a Manager, Employee or Guest gets `403` and an anonymous caller `401`.

| Endpoint                             | Permission                 | Answer                                  |
| ------------------------------------ | -------------------------- | --------------------------------------- |
| `GET /api/admin/security-settings`   | `security-settings:read`   | `200` the eight settings                |
| `PATCH /api/admin/security-settings` | `security-settings:update` | `200` all eight settings, as now stored |

| Setting                          | Allowed values                         | Default |
| -------------------------------- | -------------------------------------- | ------- |
| `minPasswordLength`              | whole number, 12 to 128                | 12      |
| `rejectPersonalDataInPassword`   | `true` or `false`                      | `false` |
| `passwordMaxAgeDays`             | whole number, 1 to 3650, or `null`: no | `null`  |
| `sessionIdleTimeoutMinutes`      | whole number, 1 to 1440                | 15      |
| `maxFailedLoginAttempts`         | whole number, 3 to 20                  | 5       |
| `ipFailedAttemptLimit`           | whole number, 5 to 500                 | 20      |
| `sprayingDistinctLoginThreshold` | whole number, 3 to 50                  | 8       |
| `securityEventRetentionDays`     | whole number, 7 to 365                 | 90      |

- **PATCH takes any non-empty subset** (`SecuritySettingsPatch`, `server/security/schemas.ts`). An
  unknown key (including `updatedBy` or `id`), an empty body, a wrong type or an out-of-range value
  is a `400`, and nothing is written. The `400` is the pipeline's generic `VALIDATION_ERROR`: it
  names no field, by design. The floor of 12 is held twice: by Zod and by `CHECK
(min_password_length >= 12)`, so a bug above the service still cannot weaken the password rule.
- **Nothing is cached.** `getSecuritySettings` is `readSecuritySettings`, the very function the
  session, login and password services call whenever they enforce a setting, so the value shown is
  by construction the value in force, and a change is visible to the next request.
- **One write.** `updateSecuritySettings` is a single upsert in one `BEGIN IMMEDIATE` transaction:
  only the named columns change, and a database without the row (which reads as the defaults) gets
  it created. The table stamps `updated_at` on insert and on every update, and `updated_by` is the
  administrator who made the change. Only the latest change is kept, not a history of changes.
- **Login protection (Module 2, Task 7.4).** The last four settings are the failed-attempt limit
  per login (B-01), the limit per IP address, the distinct-login threshold that raises a
  password-spraying event, and the retention of security events (see
  [Security events, alerts and data retention](#security-events-alerts-and-data-retention)). Zod
  and the `CHECK` constraints of `security_settings` hold the same ranges, so a limit of 2 or 21
  failed attempts is a `400` and, without Zod in front, a `SQLITE_CONSTRAINT_CHECK`. The lock
  duration and the attempt window are not settings: the assignment fixes both at 15 minutes. Each
  change is recorded as a `SECURITY_SETTINGS_CHANGED` security event that names the changed keys and
  the administrator, never the values. Whatever reads a setting (the lockout, the IP limit, the
  purge) calls `readSecuritySettings` on each use, so a new limit applies to the very next attempt.
- **Persisted.** The values are rows in the database file, so a restart of the backend returns what
  was saved (`settings-service.test.ts` closes a file database and reopens it).

When a change takes effect differs by setting; this is what the tests (SEC-23) pin down.

| Setting                                             | Takes effect                                     | How                                                                                                                                                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionIdleTimeoutMinutes`                         | the next request of every session, open ones too | `resolveSession` reads it on every request. A session already idle for longer than the new limit is revoked at that request, and raising the limit later does not bring it back.                                                             |
| `passwordMaxAgeDays`                                | the next sign-in                                 | `authStageFor` compares the age of the password with the limit at login: older than the limit (strictly: exactly that many days is still valid) gives a `PASSWORD_EXPIRED` session; `null` turns expiry off. Open sessions keep their stage. |
| `minPasswordLength`, `rejectPersonalDataInPassword` | the next password change                         | `assertPasswordPolicy` runs when a password is set (the forced first change included). Existing passwords are not re-checked.                                                                                                                |

A limit above 720 minutes for the idle timeout changes nothing in practice: the absolute 12-hour
session lifetime ends the session first.

- **Screen** (`features/admin-security/security-settings.component.ts`, routed at
  `/admin/security`): a reactive form with a switch for the personal-data rule, number inputs, and
  a "Disabled" checkbox for the maximum age (it sends `null` and switches the field off), and a
  "Login protection" group with four number inputs and the read-only text "Lock duration: 15
  minutes · attempt window: 15 minutes". Each
  field says when its setting takes effect. The limits are checked in the browser as a
  convenience, mirroring the server's, and Save sends all eight values and then shows what the
  server stored. The server's `400` carries no field, so it is shown as one message for the whole
  form, not under a field. Someone who may read the settings but not update them sees the form
  disabled and no Save button.
- **CSRF.** `PATCH` uses the same origin and session-bound XSRF checks as every other
  state-changing route.

## Security events, alerts and data retention

Module 2 adds one persistent, typed, redacted record of security-relevant happenings (lockouts, bot
detections, honeytoken hits), next to the operational log of `server/security/log-event.ts`, which
stays as it is: an event name and a request id.

**Recording** (`server/security/events.ts`). `SECURITY_EVENTS` is the registry: every event type has
a fixed severity (`INFO`, `WARNING`, `CRITICAL`) and a strict Zod schema for its `details`.
`recordSecurityEvent(db, input)` inserts the row synchronously and returns its id.

- **Redaction guard.** An event whose `details` hold an undeclared key, or any key (at any depth)
  matching `/password|token|secret|answer|captcha/i`, is refused: it throws outside production (so a
  mistake is found in development and tests) and is dropped in production (so it never fails a
  request). The message names the key, never a value. The user agent is cut to 200 characters.
- **Aggregation.** The noisy types (`CAPTCHA_FAILED`, `HONEYPOT_TRIGGERED`, `LOGIN_IP_BLOCKED`,
  `DECOY_RESOURCE_ACCESSED`) go through `recordAggregated`: one row per type, address key and
  5-minute bucket, with the count in `details.count`, so a bot cannot flood the table (1000
  identical events are one row with `count = 1000`). Only the first decoy access in a bucket starts
  alert delivery.
- **Alerts** (`server/security/alerts.ts`). An `AlertDispatcher` is `{ id, send(event) }` and is
  registered in a small registry. A type that asks for an alert (the two `CRITICAL` honeytoken
  types) is stored with `alert_status = PENDING`, handed to every dispatcher **in the background**
  under a hard timeout (3 s for a single-attempt dispatcher; the two-attempt dispatchers declare a
  bounded total), and `alert_status` and `alert_attempted_at` are written back:
  `SENT`, `SUPPRESSED` (a deliberate duplicate suppression) or `FAILED`. A dispatcher that throws,
  rejects or hangs only makes the status `FAILED`. The event is stored before anything is
  dispatched and the caller never waits, so an alert channel can neither fail a request nor lose an
  event. Dispatchers receive the event without the user agent, and never anything outside the
  declared `details`.
- **Honeytoken channels.** `CanarytokensDispatcher` calls the secret Web-bug URL named by the
  account-trap row, with only the local event id and static label in `User-Agent`. The optional
  `WebhookAlertDispatcher` posts exactly `type`, `time`, `severity` and `eventId` to the
  administrator-controlled HTTPS `ALERT_WEBHOOK_URL`. Both retry once, deduplicate per event type
  and address for five minutes, and are off when their environment configuration is absent.
- **AWS decoy.** Public `GET /api/backup/config` is an intentional lure, also advertised by
  `robots.txt`. It always returns a believable backup shape with `Cache-Control: no-store`; the two
  credential values come only from `CANARY_DECOY_AWS_ACCESS_KEY_ID` and
  `CANARY_DECOY_AWS_SECRET_ACCESS_KEY`, or harmless placeholder text when unset. Every fetch updates
  the `decoy-aws-keys` honeytoken and records the aggregated CRITICAL event. The application does
  not call AWS: using the planted credentials is what lets the external token provider observe the
  misuse.
- **Administrator event view.** `GET /api/admin/security-events` selects only the DTO columns and
  validates stored `details` again before serialization; raw login, user-agent and honeytoken
  linkage never enter the response. Strict filters cover type, severity, acknowledgement and UTC
  range, with newest-first pages capped at 100. Acknowledgement is an idempotent first-write-wins
  update carrying the administrator id and UTC time. The Angular banner requests only
  `severity=CRITICAL&acknowledged=false&pageSize=1`, once on each completed navigation and never on
  a timer, so an idle page does not keep touching its session.
- **Honeytoken administration.** The status endpoint selects only id, kind, label, enabled state,
  last-triggered time and count. A test action writes the alerting `HONEYTOKEN_TESTED` INFO event
  and dispatches it with an explicit `TEST` marker, without changing either trigger counter field.

**Retention and GDPR.** An IP address and a user agent are personal data (GDPR), and so is a login
name that somebody typed. They are kept only as long as they serve the defence:

| Table                | Kept for                                                                                                       | Why                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `login_attempts`     | 24 hours                                                                                                       | The counters only look at a 15-minute window; the rest is room for investigation |
| `captcha_challenges` | 1 hour (they are valid for 2 minutes)                                                                          | Single use, then useless                                                         |
| `security_events`    | `security_event_retention_days` (default 90, 7 to 365); an unacknowledged `CRITICAL` event up to twice as long | The audit trail; a honeytoken hit nobody has looked at must not expire unread    |

`server/maintenance/purge.ts` does the deleting. `purgeExpired(db)` deletes exactly the rows past
their horizon (with the injected clock, so the boundaries are tested). `purgeIfDue(db)` runs it
from the write path (every recorded event calls it) at most once every 5 minutes per database, never
throws, and so needs no scheduler. `npm run maintenance:purge` runs it once from the command line,
for example from cron. Nothing in this module stores a password, hash, token, CAPTCHA response or
answer; the administrator can shorten the retention, and an address that must be erased sooner can
be deleted from `security_events` by hand.

## Append-only audit trail

`audit_log` stores individual events. Every append reads the previous hash and allocates the next
`seq` from `sqlite_sequence` inside the same SQLite `BEGIN IMMEDIATE` transaction that inserts the
entry. An append inside a caller's write transaction uses a savepoint and commits with that
transaction. The clock supplies `occurred_at` as UTC ISO-8601 text with milliseconds.

`defineRoute` binds an audit recorder to the resolved user, the full trusted client IP address
and the request ID. Public requests start with an anonymous actor. A successful login binds the
verified account before creating its audit entry. Seed and retention jobs use a `SYSTEM` actor
with a generated request ID and no client address.

Services pass their write transaction to `audit.record` so login, account creation and password
changes commit with their audit entries. A required write that fails returns `500 AUDIT_UNAVAILABLE`
and rolls back the transaction. Recording an already-decided refusal preserves its original response
on failure and emits only `audit.append.failure` and the request ID to the operational log.

The v1 format is a compact JSON array in a fixed field order. Details are a single JSON **string**
inside that array, with object keys sorted lexicographically at every depth, array order preserved,
and no extra whitespace. Nullable fields stay JSON `null`. SHA-256 hashes the UTF-8 bytes of the
previous lowercase hexadecimal hash, one LF byte and the JSON array. The first row uses 64 ASCII
zeros as its previous hash.

This standalone Node.js snippet checks rows from `SELECT * FROM audit_log ORDER BY seq` using the
canonical details text in each row.

```js
import { createHash } from 'node:crypto';

function verifyAuditRows(rows) {
  const fields = [
    'seq',
    'id',
    'occurred_at',
    'actor_type',
    'actor_user_id',
    'actor_login',
    'subject_login',
    'subject_ref',
    'ip',
    'action',
    'description',
    'outcome',
    'details',
    'request_id',
  ];
  let previous = '0'.repeat(64);
  let seq = 1;
  for (const row of rows) {
    const content = JSON.stringify(['sd-audit-v1', ...fields.map((field) => row[field])]);
    const expected = createHash('sha256')
      .update(previous + '\n' + content, 'utf8')
      .digest('hex');
    if (row.seq !== seq || row.prev_hash !== previous || row.entry_hash !== expected) {
      throw new Error(`Audit chain failed at expected row ${seq}`);
    }
    previous = expected;
    seq++;
  }
}
```

The chain detects content changes and gaps across the supplied rows. Detecting tail truncation or a
complete hash rewrite requires a trusted external copy of the chain head.

For failed credential checks, the event stores the normalized login of an existing account or the
registered trap. Unknown inputs are represented by `ref:` followed by the first 16 hex digits of
HMAC-SHA-256 under `AUDIT_SUBJECT_PEPPER`. Use a separate random pepper in production and keep it
stable across deployments so the same input maps to the same reference. The event catalogue validates
details and supplies the description. The append path escapes invisible characters in user text
before hashing and storing it.

### Authentication events and detection inputs

Login records `AUTH_LOGIN_SUCCESS` with the verified account in the session-creation transaction.
`AUTH_LOGIN_FAILURE` records `BAD_CREDENTIALS`, `ACCOUNT_LOCKED`, `CAPTCHA_FAILED`, `HONEYPOT` or
`IP_BLOCKED`. The credential failure that reaches the lock threshold remains `BAD_CREDENTIALS`
and also records `AUTH_ACCOUNT_LOCKED` with a `SYSTEM` actor. The blocked-address refusal is
recorded once per full client address in each five-minute UTC bucket. A registered trap use
records `AUTH_TRAP_ACCOUNT_USED` alongside the ordinary login refusal.

- **Failed-login burst.** Five `BAD_CREDENTIALS` or `ACCOUNT_LOCKED` failures for the same
  `subject_login` or `subject_ref` within five minutes qualify. Refusals during an existing lock
  count toward the burst.
- **Success after failures.** `AUTH_LOGIN_SUCCESS` for an account qualifies after at least three
  consecutive `BAD_CREDENTIALS` failures for that account since its previous success, with all
  three in the preceding ten minutes. CAPTCHA, honeypot and IP-block refusals are excluded from
  both rules.

Logout records the authenticated actor in the revocation transaction. The first request that
encounters an idle or absolute expiry records `AUTH_SESSION_EXPIRED` as `SYSTEM` with the affected
account and the request address. The expired session stays revoked if its audit write fails.

Successful password changes record the change kind. Refusals record a fixed reason and, for a
policy violation, the fixed violation codes. Administrator resets use `PASSWORD_RESET_BY_ADMIN`.
A single account edit can write both `USER_UPDATED` with field names and `USER_ROLE_CHANGED`
with role IDs. Both entries commit with the edit.

### Audit browser and export

`GET /api/admin/audit-log` accepts user, outcome, inclusive UTC bounds and comma-separated
`action` codes. It returns pages newest first by sequence. The detail route uses the sequence
number. Both routes share a rolling five-minute view limit per session, tracked using a digest of
the internal session ID. The audit entry contains neither the session ID nor its authentication token.

`POST /api/admin/audit-log/export` accepts the same filters with action codes as a JSON array and
a format of `csv` or `jsonl`. It counts the matches and commits the export entry before sending the
file. The stream reads bounded batches in ascending sequence up to the recorded last sequence. The
exported range excludes the entry that records that export. CSV escapes spreadsheet formulas, so
use JSON Lines for byte-preserving verification. A full JSON Lines export carries the column names
and canonical details text used by the verification snippet above. For a filtered export, recompute
individual entries using their own `prev_hash`. Sequence gaps in a filtered file may reflect the
filters.

### Audit integrity and head anchor

`POST /api/admin/audit-log/verify` requires `audit-log:verify` and CSRF. It checks the chain from
the genesis through the head selected at the start of the run. It reads up to 1,000 entries per
batch and yields between batches. A second run in the same backend process returns
`409 VERIFICATION_IN_PROGRESS`. The verification result describes the scanned range, and the
subsequent `AUDIT_LOG_VERIFIED` entry records the outcome, count, and first problem if present.
`GET /api/admin/audit-log/integrity` requires `audit-log:read` and returns the latest recorded
summary and UTC timestamp. The admin browser can filter its table to the affected entry when
that row still exists.

After a transaction appends audit entries and commits, the backend updates a separate
`head-anchor.json` by atomically renaming a private temporary file. The file contains only
`seq`, `hash`, and `writtenAt`. Its mode is `0600`, and its parent directory must have mode `0700`.
For a file-backed database the default is `audit/<database-filename>.head-anchor.json` beside the
database. `AUDIT_ANCHOR_PATH` can override it. Use a dedicated private directory outside all
public and frontend directories and the git-ignored `head-anchor.json` filename. Use a fresh
database and anchor pair when rebuilding a disposable environment.

The verification checks that the anchored sequence and hash still exist in the chain. A removed
tail or recomputed history that changes the anchored hash produces `HEAD_MISMATCH`. A matching
anchor behind the database head is valid after an interrupted write. A nonempty log with no
anchor returns `ANCHOR_MISSING`. If the database and anchor disagree, later commits preserve the
existing anchor. An anchor write failure is logged after the database commit. A host-level attacker
who can rewrite both files can defeat this check. SD-89 specifies an off-host copy to cover that case.

The append-only SQLite triggers protect against accidental edits and deletes through the
application. Conformance tests reject mutation routes and audit settings, and SQL lint rejects
audit update and delete calls. A person with direct write access to the database can remove its
triggers. Chain verification detects changed records and missing middle entries. The separate
anchor detects a removed tail or an alternate, internally consistent history. An off-host copy
can retain the original witness if the machine holding both local files is compromised. The
[audit log runbook](audit-log.md) exercises these guarantees with disposable fixtures.

### Scheduled verification and tamper alerts

Committed audit writes trigger a background check. The first write is eligible immediately if
there is no `AUDIT_LOG_VERIFIED` entry. Subsequent checks use the newest verification timestamp
and `AUDIT_VERIFY_INTERVAL_MINUTES`, which defaults to 60. A check records as `SYSTEM`, and a
database transaction rechecks the interval before saving the result. Run `npm run audit:verify`
from cron to force a check during quiet periods. It prints the result as JSON and exits `0` for
an intact log or `1` when it finds tampering or cannot complete verification.

A tampered result records `AUDIT_TAMPER_DETECTED` with the first problem. A changed finding
also adds `ALERT_RAISED` and a `CRITICAL` `DETECTION_ALERT` in the same transaction. The latest
finding is persisted in the audit trail, so repeated checks of the same sequence, ID, and problem
kind do not send duplicate alerts across restarts.

After commit the alert dispatcher appends one JSON line to `alerts/security-alerts.jsonl` beside
the database. `ALERT_FILE_PATH` can point to another private file. The file has mode `0600` and
its directory has mode `0700`. If `ALERT_WEBHOOK_URL` is configured, the same alert ID is sent
through the existing webhook dispatcher. Delivery failures appear as `FAILED` on the security
event, and the committed verification and finding remain available for investigation.

### Login detection and alert review

The detection engine receives the audit entries from a committed transaction. Rule evaluation
runs after the write returns. It uses the triggering entry's time and sequence to bound the input
even when later entries have already committed. Five credential failures or lock refusals for the
same subject in a rolling five-minute window raise a warning. A successful login after three
wrong passwords within ten minutes of that login raises a critical alert. A previous success
resets the second rule. CAPTCHA, honeypot, and IP block refusals do not contribute to either rule.
Unknown accounts are grouped by their audit subject reference.

Alert creation and the five-minute cooldown check run in one SQLite transaction. The audit row
and security event share an ID with the private JSON Lines delivery. Operational rule failures
leave the original request and its audit record intact. The admin audit page lists both rules
and their last alert times. A security event links to its inclusive audit sequence range, and
acknowledging the event clears its contribution to the critical banner.

### Optional audit integrations

The inbound Canarytokens webhook authenticates before parsing, deduplicates deliveries and
records a critical event with outbound dispatch suppressed. The optional Loki shipper reads
committed entries in sequence and keeps an acknowledgement cursor in SQLite. Both integrations
are exercised with local stubs. Their configuration, privacy boundaries and recovery procedures
are in the [Canarytokens runbook](canarytokens.md) and the [Loki runbook](loki.md).

## HTTP response hardening and deployment

Next.js applies these headers to every `/api/**` response: `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
`Cross-Origin-Resource-Policy: same-origin`, and
`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`. The API emits no CORS
headers, so a foreign-origin preflight is never granted.

The separately served SPA should use a nonce- or hash-based policy tailored to its production
assets, starting from `default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors
'none'`. For the standard Turnstile widget it must add
`script-src 'self' https://challenges.cloudflare.com` and
`frame-src https://challenges.cloudflare.com`; `connect-src` does not need a Cloudflare origin.
For reCAPTCHA v3 it must instead add `https://www.google.com/recaptcha/` and
`https://www.gstatic.com/recaptcha/` to `script-src`, add
`https://www.google.com/recaptcha/` and `https://recaptcha.google.com/recaptcha/` to `frame-src`,
and add `https://www.google.com/recaptcha/` to `connect-src` (Google's
[CSP guidance](https://developers.google.com/recaptcha/docs/faq#im_using_content-security-policy_csp_on_my_website_how_can_i_configure_it_to_work_with_recaptcha)).
The API's own `default-src 'none'` policy above stays unchanged. Do not add `unsafe-eval`; avoid
`unsafe-inline` by using nonces or hashes. At the HTTPS reverse proxy, send
`Strict-Transport-Security: max-age=31536000; includeSubDomains` only after every covered subdomain
is permanently HTTPS; add `preload` only after satisfying the browser preload requirements.

## CAPTCHA provider selection and outage fallback

Every form asks the public config endpoint for the provider selected by the server and submits the
same provider-neutral `captcha` field. Login defaults to the local reversed-string challenge;
password changes default to Turnstile and can select reCAPTCHA v3 without changing form code. The
reCAPTCHA adapter uses Google's classic `siteverify` endpoint, which remains available for
Cloud-migrated keys according to Google's
[migration guide](https://docs.cloud.google.com/recaptcha/docs/migrate-recaptcha), and additionally
binds the result to action, hostname, age and a configurable minimum score. This adapter's explicit
site-key-plus-secret configuration selects that classic/migrated flow; a native Enterprise-only key
would instead require the assessment API and is not accepted as a silent substitute. The adapter
maps the internal `change-password` purpose to the Google-compatible
`change_password` action; that translation is returned by the config endpoint and never leaks into
form code. It rejects responses that contain provider error codes even if they also report success,
preserving the application's fail-closed rule.

Turnstile remains strictly fail-closed unless `CAPTCHA_FALLBACK=internal` is explicitly set. With
that flag, five consecutive `UNAVAILABLE` results open a process-local circuit for five minutes.
During that bounded interval the config and challenge endpoints expose the internal provider for
password-change forms; the client re-reads config after a provider-unavailable submission. One
`CAPTCHA_PROVIDER_ERROR` event is recorded for the outage. A success, a non-availability failure,
or the cool-down expiry resets the consecutive-failure state. Because this simple breaker is
process-local, a multi-instance deployment needs shared breaker state if every instance must switch
at exactly the same time.

The browser suite never depends on a provider network. Its backend process sets the login provider
to internal with `CAPTCHA_TEST_MODE=true`; `TEST-SOLVED` is accepted only after an issued challenge
and consumes it exactly once. Playwright intercepts the Turnstile script URL and exposes the same
explicit-render callback contract, while `TURNSTILE_VERIFY_URL` points the backend to a localhost
stub. Production startup rejects both test overrides and all published Cloudflare dummy-key
families. Hosted Canarytokens delivery is similarly excluded from CI: the local CRITICAL event is
the automated assertion, and the redacted e-mail is a separate operator-run evidence step.
