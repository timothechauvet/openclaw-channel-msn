# AUTH — Registration, Login, Password Verification, Tokens

Read [OVERVIEW.md](OVERVIEW.md) first for SNAC/TLV/SAPI/QMI conventions.

Authentication spans three layers:

1. **Client wire layer** — OSCAR `BUCP__` foodgroup (0x0017) on the NxServer BucP service.
   File: `escargot-nxserver/Server/Services/BucP/SNAC/BucP/FgBucpHandler.cs`.
2. **Server auth orchestration** — `SvcBucpAuth` decides pass/fail and requests a BOS
   reservation. File: `escargot-nxserver/Server/Services/BucP/SvcBucpAuth.cs`.
3. **Microservices** — UAU verifies passwords (true/false only); UMF holds user records &
   registration; UWH mints/verifies session tokens.

---

## 1. Login handshake (OSCAR / MSNP-via-gateway both terminate here)

Service level gates each step; a wrong-order SNAC gets `ERROR__CODE_INSUFFICIENT_RIGHTS`.
Progression of `clientConn.ServiceLevel` (constants `DxConst.SERVICE_LEVEL_*`):
`AUTH_MULTISTAGE` → (`AUTH_SECURID` if MFA) → `AUTH_LOGIN` → BOS.

### 1a. Challenge (MD5 flow) — `BUCP__CHALLENGE_REQUEST` (0x0006) → `_RESPONSE` (0x0007)
Request TLVs decoded (`FgBucpHandler.ProcChallengeRequest`):
- `OSERVICE__TLV_TAGS_USERNAME` (0x0001) — required; normalized, stored on connection.
- `OSERVICE__TLV_TAGS_SECURID` (0x004B) — presence triggers MFA path if enabled.
- `OSERVICE__TLV_TAGS_NN_REGIS_CAPABLE` (0x005A) — Netscape Network flag, stored.

If MFA required (`UserMfaRequirement.IsRequired`), server sends `BUCP__SECURID_REQUEST`
(0x000A) and awaits `BUCP__SECURID_RESPONSE` (0x000B, 6-digit code → `UserMfaVerifier.Verify`).
Otherwise it replies with a challenge: `int16 length` + challenge bytes
(`GenerateTicket.GenerateChallenge()`, stored as connection property `auth_challenge`), and
advances to `SERVICE_LEVEL_AUTH_LOGIN`.

### 1b. Login — `BUCP__LOGIN_REQUEST` (0x0002) → `BUCP__LOGIN_RESPONSE` (0x0003)
`FgBucpHandler.ProcLoginRequest` → `SvcBucpAuth.Login("BucP", tlv)`. Note: after sending the
response the server sends `FLAP FRAME_SIGNOFF` **without dropping the socket** (workaround so
AIM/Linux clients reach BOS first; connection self-drops since it never went online).

**Request model** `BucpLoginRequestModel` (`cool/CoolSNAC/Foodgroups/BucP/Models/`), key TLVs:

| TLV | Field | Notes |
|---|---|---|
| 0x0001 | Username | required |
| 0x0002 | Password | plaintext-in-TLV form (roasted); or… |
| 0x0025 | Response | …MD5 challenge-response (`OSERVICE__TLV_TAGS_RESPONSE`) |
| 0x004C | UseSecure | SSL_USE_SSL |
| 0x0003 | ClientVersionName | |
| 0x0016 | ClientID | + version major/minor/point/build (0x0017–0x001A) |
| 0x004A | MultiConnLevel | byte; combined with mobile flag |
| — | Cool/Machine/Gateway fields | version fingerprinting, gateway relay info |

`password = request.Password ?? request.Response`. Empty username → `AUTH_ERR_INCORR_USER_OR_PASSWORD`;
empty password → `AUTH_ERR_INVALID_USER_OR_PASSWD`.

**`SvcBucpAuth.Login` flow (exact order):**
1. Parse TLVs (`FromTlv`); log unexpected TLVs.
2. **Login fail rate-limit**: `MemCache("local_limit:bad_login", username)`; >10 fails in
   15 min → reject.
3. **Classify client** (`ClientClassifier` — missing lib, see holes). ICQ clients that send
   a non-UIN username are hard-rejected (`AUTH_ERR_BAD_RESV_STATUS`).
4. If connection listener type != "server" (i.e. a gateway/direct client) reset gateway/IP
   spoof fields.
5. **Blacklist**: `UserSuspendedCache.Check`, `BlacklistedHosts.Check(ip)`.
6. **Password verify** → UAU (`PasswordVerifyRequest.Verify`, section 3), unless
   `NxConfig.BucpDevLoginByPass` (debug bypass returns success).
7. **User details** → UMF (`UserLookupRequest.ByUsername`). Checks: `IsDeleted`,
   `IsSuspended` (caches on hit), `TimeExpires`, and `EvilPermanent + EvilTemporary > 800`
   → `AUTH_ERR_USER_TOO_EVIL`.
8. **MFA safety recheck** if `userDetails.HasMfa`.
9. **BOS reservation**: build `BosRequestModel` and call `BosAuthorizer.Request(bosReq)`
   (lib missing — this issues the reconnect host + login cookie). `PreferPort = 5190`.
10. `SecurityLog.AuthSuccess`.
11. **Port workaround**: if reconnect host contains `:5190` and client class is `MSN`/
    `MSN-Special`, strip the port from `ReconnectHere`.
12. Return `BucpLoginResponseModel`.

**Response model** `BucpLoginResponseModel` TLVs: Username(0x0001), ErrorUrl(0x0004),
ErrorSubCode(0x0008), ReconnectHere `host:port` (0x0005), Cookie(0x0006), Email(0x0011),
RegisStatus(0x0013), ChangePassUrl(0x0054, formatted with country/language), SslState(0x008E),
SslCertDomain(0x008F). On error, `SvcBucpAuth.Error()` sets username to `"iamerror"` when
missing and logs to `SecurityLog.AuthFailure`.

**Error subcodes** (`OServiceConst.OSERVICE__AUTH_ERR_*`) map from SAPI error names:
`AUTH_ERR_LOGIN_FAIL`/`SAPI_ERR_NO_RESULT` → `MISMATCH_USER_OR_PASSWD` (+mismatch URL);
`AUTH_ERR_BAD_INPUT` → `BAD_INPUT`; anything else → `SERVICE_TEMP_UNAVAIL` (logged).

---

## 2. Password storage & verification (UAU microservice)

**Design invariant (from README):** UAU never returns secrets — only success/failure. All
routes under `password/*`. Table `_tb_uau_users_passwords` (PK `user_id,type`; unique
`login,type`; `password varchar(2048)`). Pending table `_tb_uau_users_passwords_pending`.

`(login, type)` composite. `type` ∈ `standard` | `legacy` | protocol name (`aol`,`msn`,`oscar`).
`UnifiedPasswordEntry.Read(useFallback=true)`: if type is not `legacy`/`standard`, the query
also falls back to a stored `legacy` row (`type IN (@type,'legacy')`). Missing user → model
with `UserID = 0` (distinguishes "not found" from DB error = null).

### POST `password/verify` — `PasswordVerifyModel`
Fields: `Login`, `Type`, `Challenge` (bytes), `Password` (bytes), `ServerID`, `ServiceID`,
`IPAddress`, `ClientClass{Service,Name,Brand,Version,Hash}`.
`VerifyController` branches on type:

**`standard`** → `PasswordStandard.Verify(provided, stored, out update)`:
- Stored format `type*subtype*payload`. Supported:
  - `nina-pbkdf2` → `pbkdf2_sha256$<iters>$<salt>$<b64hash>`; PBKDF2-HMAC-SHA256, default
    **24000** iterations, 32-byte key. `Hash()` produces storable string; **salt kept at 15
    hex chars for Escargot 1.0 back-compat** (flagged as tech debt UAU-10004).
  - Legacy import hashes, each auto-upgraded to pbkdf2 on success (returns `update`):
    `nina-256` = `SHA256("NINA"+SHA256(SHA256(pw)+pw))`; `nina-bb` = `md5(md5(salt)+md5(pw))`;
    `md5`; `sha1`.
- Controller writes the upgraded hash back via `storedEntry.Update` (`IsPlain=false` so it's
  not re-hashed).

**`legacy`** (any non-standard type) → `PasswordLegacy.Decrypt(stored)` then per-protocol
compare. **Legacy passwords are recoverable/reversibly stored**: AES-CBC, key read from
`<base_path>/.secure/legacy-storage.key` (process exits fatally if absent), stored as
`nina*aes*<b64 iv>$<b64 ct>`.
- `aol` → `AolVerify.Plaintext`.
- `msn` → challenge form `provided == MD5(challenge + stored)` (`MsnVerify.Challenged`) else
  plaintext.
- `oscar` → `OscarVerify.Challenged` (challenged), `OscarVerify.Plaintext`, or roasted
  `OscarXor.Verify` (with a second `xor` variant). **ICQ 8-char quirk**: if no match and
  `password.Length > 8` and `ClientClassName == "ICQ"`, retry against `password[..8]`.

### PUT `password/Change`, DELETE `password/Change` — `ChangeController`
### POST/PUT/DELETE `Pending/*` — `PendingController` (+ `PendingPasswordHandlers`) manage the
pending-password table used during registration/activation before the account exists.

---

## 3. Registration & activation (UMF microservice)

Client side (OSCAR): `BUCP__REGISTER_REQUEST` (0x0004) → `_RESPONSE` (0x0005), plus captcha
(`BUCP__REGISTRATION_IMAGE_REQUEST` 0x000C → `_REPLY` 0x000D), retry code
(`BUCP__ACTIVATE_RETRY_REQUEST` 0x001A) and activation
(`BUCP__ACTIVATE_USERNAME_REQUEST` 0x001C). Handlers live in `FgBucpHandler`; heavy lifting in
`Services/BucP/SNAC/BucP/FauxCRASS/FcRegistration.cs` (`RegisterCheckFields`, `RegisterProcess`,
`ResendCode`, `Activate`) and `FcCaptcha` (GIF/JPEG/PNG captcha, 48–640 × 16–480, 5–6 chars).
Gated by `NxConfig.BucpRegistrationEnabled`; classic-ICQ registration (TLV 0x0001) is rejected
with `CRASS_ERR_SERVICE_UNAVAILABLE`. Captcha requests capped at 6 per connection.

Register request TLVs: ICQ_DATA(0x0001, rejected), USERNAME(0x0002), PASSWORD(0x0003),
EMAIL_ADDR(0x0004), PRIVACY(0x0005), IMAGE_TEXT(0x0009), DOB(0x0016), AGREE_TERMS(0x0017),
SHORT_CODE(0x0018, activation). If `NxConfig.BucpRegistrationSkipVerification`, response
`Email` is nulled to signal "no verification needed".

Server-authoritative record: **UMF** `RegisterController`:
- **POST `Register`** (`UserPendingRequestModel`): checks pending email, username availability
  (`UserExists`/`PendingExists`), display-name collision (normalizes display as a username to
  block impersonation), optional 32-hex invite code. Creates a pending entry
  (`Register/Libraries/PendingEntry.cs`) and returns an activation UUID.
- **POST `Register/activate`** (`UserActivateModel`) — finalize by code → creates real user.
- **POST `Register/activate/request`** (`UserActivateRequestModel`) — (re)issue activation.

User records & profile mutations: **UMF** `Facets/Users/UserDetailsController.cs`
(`users/user/{username}/details`, PUT sub-routes: `alias`, `bart-info`, `buddy-auth`,
`display`, `format`, `email-primary`, `regis-status-pref`, `suspended`, `time-last`,
`time-password`, `time-seen`) and lookups `UserLookupController.cs` (`user-lookup/id/{id}/details`,
`.../id/details/batch`, `/email`, `/recruiter`; `?cached=` toggles cache).

---

## 4. Session tokens (UWH microservice) — the reservation handshake

After `SvcBucpAuth` gets a BOS reservation, the client reconnects to BOS with the cookie; BOS
verifies via UWH. Three "backporch" token kinds:

- **BOS** — primary session; may `LinkedID` to a parent session; may **not** carry a
  `SessionID` (it creates one). Verify **creates the session + q-state**.
- **SOS** — a service attached to an existing session (`sos/{sessionID}/create`).
- **EXT** — external/extra service connection, same shape as SOS.
- **SSO** — short-lived web single-sign-on (separate `SSOController`, Redis-cached).

Token record `TokenSchemaModel` (`platform-adqi/Models/UsersWhiscer/Tokens/`) stored in
`uwh_sessions._tb_uwh_tokens_token`, keyed by **`hash = SHA512(token)`** (raw token never
stored). Metadata is a MessagePack-serialized `Dictionary<string,object?>` in `MetadataData`.
Fields include Server/Service IDs, ServiceName, Session/Linked IDs, User/Username, Gateway
info, Authorizer info, IPHash/IPVerify, full client classification, locale, TimeExpires,
IsReconnect/IsUsed/UseIPv6/UseSecure.

### Create — `TokenController`
- `POST tokens/bos/create` (`BosCreate`) — rejects if `SessionID` present; validates
  `LinkedID` parent exists and isn't already child-linked.
- `POST tokens/sos/{sessionID}/create`, `POST tokens/ext/{sessionID}/create` — set
  `SessionID`, verify parent session `Exists()`.
- All funnel to `UnifiedCreate`: require Token/ServerID/ServiceID/ServiceName/UserID, set
  `Hash = SHA512(Token)`, insert via `TokenEntry.Create`.

### Verify — `TokenController`
- `PUT tokens/bos/verify?qstate=<bool>` (`BosVerify`) — the big one:
  1. Read token by hash; reject if missing / `IsUsed` / expired.
  2. **Security checks**: `ServiceName=="bos"` and token vs verify Server/Service IDs match;
     `IPVerify` match (`AUTH_ERR_TOKEN_BAD_HOST`). *(Note the `||` chain at line 310 is a
     latent bug — it always trips unless every clause is equal; documented, not fixed.)*
  3. **IP limit**: `SessionsStats.IPLimitReached` → `AUTH_ERR_SAME_IP_RESERVATION`.
  4. User lookup via UMF.
  5. Build `UserSessionModel`, **merge stored-token metadata with verify metadata**
     (version fields tracked with `:old` shadow keys; `connection_id`/`ip_port` taken from
     verify only), apply overrides (reconnect, secure, multiconn+flags via
     `SnacHelpers.MultiConnLevel`, locale).
  6. **Reclassify** client (`ClientClassifier.FromClient(stored, verify).Classify()`).
  7. Create session (`SessionDbEntry.Create`) + mark token `IsUsed`, create parent service
     entry (`ServiceEntry.Create`, `IsParent=true`).
  8. **Multiconn**: level `MULTI` → `SessionsManager.MultiConnBumpSingle`; else
     `MultiConnIsolate`. Rebuild q-state (`QStateManager.RebuildQState`).
  9. Return `UserSessionServiceQStateModel { Session, Service, QState? }`.
- `PUT tokens/sos/verify`, `PUT tokens/ext/verify` → `UnifiedVerify`: **cannot mutate the
  session**, only attach a non-parent service (`IsParent=false`) to the existing (still
  connected) session; merges `service_info` + connection/gateway/ip metadata.

### SSO — `SSOController`
- `POST tokens/SSO` (`Create`) — requires Token/URL/ServerID/ServiceID/UserID; caches in
  `NetworkCache("uwh_sessions","tokens","sso/<b64 token>")` with TTL `TimeExpires` (default
  86400 s).
- `PUT tokens/SSO/verify` — fetch by token; 404 if absent.

Session records live in `uwh_sessions._tb_uwh_sessions_session` (see full column list echoed in
[PRESENCE.md](PRESENCE.md)); the aggregate presence unit is q-state
(`_tb_uwh_sessions_qstates`).

---

## Interface quick-reference

| Direction | Endpoint / SNAC | Payload |
|---|---|---|
| Client→BucP | SNAC 0x0017/0x0006 | challenge req (username, securid?) |
| BucP→Client | SNAC 0x0017/0x0007 | `int16 len` + challenge bytes |
| Client→BucP | SNAC 0x0017/0x0002 | login TLVs (see 1b) |
| BucP→Client | SNAC 0x0017/0x0003 | reconnect host+cookie, or error subcode+URL |
| BucP→UAU | `POST password/verify` | `PasswordVerifyModel` → true/false |
| BucP→UMF | `GET user-lookup/...` | `UserDetailsModel` |
| BucP→(Deluxe) | `BosAuthorizer.Request` | reservation → cookie (**lib missing**) |
| BOS→UWH | `PUT tokens/bos/verify` | `TokenSchemaModel` → session+service+qstate |
| service→UWH | `PUT tokens/{sos,ext}/verify` | attach service to session |

## Holes in AUTH knowledge
- **BOS login cookie format & reservation logic**: `BosAuthorizer` / `BackPorch` /
  `GenerateTicket` are in the missing `Platform/Deluxe`. We know inputs/outputs, not internals.
- **`ClientClassifier`** (fingerprinting → ClassName/Brand/Version/Hash) is missing; the
  classification names (`ICQ`, `MSN`, `MSN-Special`, `AIM`, `AOL`) are only observed via usage.
- **MFA** provider (`UserMfaRequirement`, `UserMfaVerifier` — "EnterpriseServices") is present
  as ADQI request stubs only; the actual verification backend is external/enterprise.
- **MSNP auth mapping** (how Snailboat turns MSNP `USR TWN`/Passport into a BucP login) is in
  the missing Snailboat gateway. The legacy `msnclient` shows the *old Python* Passport flow,
  which is not this codebase.
- The `BosVerify` service-name comparison at `TokenController.cs:310` uses `||` where `&&`/a
  proper mismatch check is intended — surfaced as a probable defect, left unchanged.
