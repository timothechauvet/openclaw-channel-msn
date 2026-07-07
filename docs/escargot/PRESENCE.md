# PRESENCE — Status, buddy arrive/depart, locate, permit/deny, sessions

Read [OVERVIEW.md](OVERVIEW.md) first. Presence is the aggregate of *session state* (UWH) and
*live BOS foodgroup handling* (NxServer). The central server-side unit is `BosPresence`
(a partial class split across files) plus the per-user **q-state**.

Primary files (`escargot-nxserver/Server/Services/BOS/`):
- `Presence/BosPresence.cs` (+ `.Access`, `.Bart`, `.Buddies`, `.Feedbag`, `.Icq`, `.PD`,
  `.Stati`) — presence engine.
- `Presence/BosPresenceUserInfo.cs` — builds the on-wire "user info" TLV block.
- `SNAC/Buddy/FgBuddyHandler.cs` — buddy list arrivals/departures (foodgroup BUDDY__ 0x0003).
- `SNAC/Locate/FgLocateHandler.cs` — user profile/away info (LOCATE__ 0x0002).
- `SNAC/PD/FgPdHandler.cs` — permit/deny (PD__ 0x0009).
- `SNAC/OService/*` — service-level control, status set (OSERVICE__ 0x0001).
- Session storage: `microservices-userswhiscer/` + `platform-adqi/Models/UsersWhiscer/`.

---

## q-state — the unit everything reads before acting

`UserQStateModel` (`platform-adqi/Models/UsersWhiscer/Sessions/UserQStateModel.cs`), persisted
in `uwh_sessions._tb_uwh_sessions_qstates` and cached. It is the *rolled-up* presence view of
a user across all their sessions. Key columns (from `users_whiscer-2.0-init.sql`):

| Column | Meaning |
|---|---|
| `username` (unique key) | owner |
| `change_key` / `change_time` | state-change token + ms timestamp (for QUERY_IF_MODIFIED) |
| `boss_id` | user's allocated BOSS server (may differ from a session's during migration) |
| `multiconn_level` | multiconnection capability (flags stripped) |
| `privacy_flags` | `OSERVICE__PRIVACY_FLAGS` — hide reg date / idle time |
| `pd_mode` | `OSERVICE__PD_MODE` — overall permit/deny mode |
| `pd_flags` | `FEEDBAG__PD_FLAGS` |
| `pd_permit` / `pd_deny` | serialized HashSets (feedbag+temp), hard cap 660 each |
| `buddies` | serialized HashSet of all authorized+temp buddies, cap 660 |
| `certificates` | S/MIME cert blob |
| `permissions` | flags toward other users |
| `signature_time/mime/data` | profile signature |

Runtime q-state also exposes `Flags` (0 = offline), `PermitMask`, `SupporterStatus`,
`IsLimited`, `HasOfflineIm`, `Alias`, `StatusFlags`. `QStateMaster.Read(username)` is the
hot-path lookup; `QStateManager.RebuildQState/GetQState` (UWH) recompute it. Managed by
`Server/Peers/Sessions/QStateMaster.cs` and UWH `Sessions/QStateController.cs`.

## Sessions

`UserSessionModel` / `UserSessionSchemaModel` in `uwh_sessions._tb_uwh_sessions_session`. One
row per connection instance. Notable columns (verbatim from schema, abridged):
`session_id/state binary(20)`, `linked_id` (parent for linked sessions), `server_id`,
`service_id`, `instance_id`, `access_id` (viewrules), `boss_id`, `flags`, `ip_hash/real/port/
geo`, `client_id/distro/type`, `client_class_service|name|brand|version|hash` (OSCAR / AOL /
TOC / WebAPI / Snailboat; AOL/AIM/ICQ/MSN), `client_capabilities` (JSON CLSIDs),
`permit_mask` (`OSERVICE__USER_FLAGS` bitmask of allowed classes), `locale_country/language/
script`, `time_active/idle/online`, `status_flags/time`, `supports_hostsig`.

**UWH session REST** (`microservices-userswhiscer/Sessions/`):
- `PUT sessions/{username}/bump` — force-disconnect a session (multiconn/reconnect).
- `GET sessions/search/{scope}?filter=` — session search.
- `PUT sessions/server/init` — server bootstrap (registers a BOSS instance).
- `GET qstate/{username}` / `PUT qstate/{username}` / `GET qstate/{username}/rebuild` /
  `GET qstate/{username}/online?session_id=` — q-state read/update/rebuild/liveness.
- `qstate/{username}/session/{sessionID}/…` — per-session: `PUT` update, `GET isolate`
  (multiconn isolation), `GET rebuild`, `POST/PUT/DELETE service/{connectionID}`
  (service connected / update / disconnected). See `QStateSessionController.cs`.

`SessionsMaster` (NxServer `Server/Peers/Sessions/`) tracks live FLAP connections;
`UsernameConnections(username, "bos")` returns sockets for local delivery;
`SessionUpdateQueue` batches updates to UWH.

---

## Setting status — `BosPresence.Stati` (called from OSERVICE handlers)

- `StatusFlagsSet(conn, statusFlags, immediate)` — no-op if unchanged+online; sets on q-state
  and session immediately (invisible must precede other traffic), then
  `SessionsMaster.SessionUpdateQueue(... ChangeFlags=StatusFlags ...)`.
- `UserExtFlagsSet(conn, extFlags, …)` — pushes `UserExtFlags` (UWH support partial).
- `ClientTypeSet(conn, clientType, …)` — reported client type via extended info.
- `AliasSet(conn, aliasBytes)` — length-checked (`CoolConst.SYSTEM_LOGIN_MAX` = 96 bytes),
  pushes to UMF `UserDetailsRequest.UpdateAlias`, updates q-state locally pending QMI.

Change propagation uses `UserQStateUtil.SessionChanges` flags in `UserSessionUpdateModel`.
Status changes fan out to watchers as BUDDY__ARRIVED updates.

---

## Buddy arrivals/departures — `FgBuddyHandler` (BUDDY__ 0x0003)

Routes: `ERR`, `RIGHTS_QUERY(0x0002)`→`RIGHTS_REPLY(0x0003)`, `BUDDIES_ADD(0x0004)`,
`BUDDIES_DEL(0x0005)`, `WATCHER_LIST_QUERY(0x0006)`→`WATCHER_LIST_RESPONSE(0x0007)`,
`WATCHER_SUB_REQUEST(0x0008)`, `TEMP_BUDDIES_ADD(0x000F)`, `TEMP_BUDDIES_DEL(0x0010)`.
Server-pushed: `WATCHER_NOTIFICATION(0x0009)`, `REJECT_NOTIFICATION(0x000A)`,
`ARRIVED(0x000B)`, `DEPARTED(0x000C)`.

`SendArrived(conns, buddies, …)` / `SendDeparted(...)` push presence deltas (keyed by
`IUserQStateModel`) to one or many connections. `ProcBuddiesAdd/Del` (also temp variants)
subscribe/unsubscribe the client to buddies' presence. Old-style buddy list (pre-feedbag SSI)
lives here; modern clients use the Feedbag (see [CONTACTS.md](CONTACTS.md)).

`BosPresence.Buddies` engine (server-internal, not SNAC):
- `BuddiesCheck(qState, set)` — split into local vs remote/foreign (IMX) users.
- `BuddiesGet(qState)` / `BuddiesAdd(qState, adding, out rejects, isTemp)` /
  `BuddiesDel(qState, removing, isTemp)` — mutate the 660-cap buddy set with count guards.
- `OnBuddiesAdd/OnBuddiesDel` — post-mutation presence subscription side effects.

---

## Locate (profile / away message) — `FgLocateHandler` (LOCATE__ 0x0002)

**Active** routes: `ERR`, `RIGHTS_QUERY(0x0002)`→`RIGHTS_REPLY(0x0003)`,
`WATCHER_SUB_REQUEST`, `SET_INFO(0x0004)` (`ProcSetInfo` — sets profile + away/available
messages + capabilities), `FIND_LIST_BY_EMAIL`, `USER_INFO_QUERY2` (`ProcUserInfoQuery2`).
**Declared but commented out** (present as code, disabled in the router): `USER_INFO_QUERY`
(0x0005), `GROUP_CAPABILITY_QUERY`, `MY_LOCATION_QUERY`, `DIR_INFO_SET/GET_QUERY`,
`KEYWORD_INFO_SET/GET_QUERY`. Directory (ODir/MDir) info is thus partially wired.

`BosPresenceUserInfo.BuddyInfo(qState, Details.{Basic|…}, omitOns)` assembles the standard
user-info block (format name, evil %, status/flags TLVs, capabilities, BART IDs, times) that
LOCATE, BUDDY__ARRIVED, and ICBM delivery all reuse.

---

## Permit/Deny — `FgPdHandler` (PD__ 0x0009) + `BosPresence.PD`

Routes: `ERR`, `RIGHTS_QUERY(0x0002)`→`RIGHTS_REPLY(0x0003)`,
`SET_GROUP_PERMIT_MASK(0x0004)`, `PERM_LIST_ENTRIES_ADD/DEL(0x0005/0x0006)`,
`DENY_LIST_ENTRIES_ADD/DEL(0x0007/0x0008)`, `TEMP_PERMIT_LIST_ENTRIES_ADD/DEL(0x000A/…)`.
Modes are `OSERVICE__PD_MODE` (allow all / deny all / permit-some / deny-some / permit-on-list);
group permit mask is `OSERVICE__USER_FLAGS` (which *classes* of user may interact).

**How PD gates messaging** (used by ICBM router, see [MESSAGING.md](MESSAGING.md) step 6):
a bidirectional bitmask test —
`(sender.Flags & receiver.PermitMask) != 0` **and** `(receiver.Flags & sender.PermitMask) != 0`
— both must hold or delivery fails with `REMOTE_IM_OFF`. Explicit deny/permit lists (660 cap,
in q-state `pd_permit`/`pd_deny`) and `BosPresence.CanInteract(qSender, target, checkReverse,
isImx)` provide the per-user allow/block check.

`DefaultPermitMask = OServiceConst.DefaultPermitMask` (set on session creation in
`TokenController.BosVerify`).

---

## Service levels (gate every foodgroup)

`DxConst.SERVICE_LEVEL_*` progression (from `NxConfig`/handlers): `INIT` → auth stages
(`AUTH_MULTISTAGE`, `AUTH_SECURID`, `AUTH_LOGIN`, `AUTH_REGISTER`) → `SYNC_RIGHTS` (client is
syncing rights/lists) → `ONLINE` (fully present, `CLIENT_ONLINE` sent). Handlers guard each
subgroup with `when serviceLevel …`; wrong level → `ERROR__CODE_INSUFFICIENT_RIGHTS`. Presence
is only broadcast once a session reaches `ONLINE`; `TimeConnected`/`IsConnected` on the service
entry are set at `CLIENT_ONLINE`.

## Cross-server presence
When a buddy is on a different BOSS (`!BosPresence.SameBoss`), arrivals/departures and status
changes propagate over QMI (`BosQManager` publisher, `UserSessionUpdateQMsg`/
`UserQStateUpdateQMsg` in `platform-adqi/Models/UsersWhiscer/Sessions/Update/`). SAS relays
presence to federated (IMX/Sprawl) networks (`platform-adqi/Models/SAS/Sprawl/Users/
SprawlUserXStateModel.cs`).

## Holes in PRESENCE knowledge
- LOCATE directory/keyword/group-capability handlers exist in source but are **disabled**
  (commented routes); their behavior is not guaranteed.
- `IUserQStateModel` and full `UserQStateModel` runtime field set live partly in the missing
  `Platform/Deluxe`; only DB columns + observed properties are documented here.
- ICQ-specific presence (`BosPresence.Icq`, ICQ broadcast blob/type) is thin in the dump.
- Exact `status_flags` bit meanings depend on `OServiceConst` (present) cross-referenced with
  client version — treat as protocol-version-dependent.
