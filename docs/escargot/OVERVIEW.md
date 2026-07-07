# Escargot Backend — AI Documentation Index

Zero-shot orientation for agents working against `./escargot-codebase`. Read this file
first; then read the module file matching your task:

| Module | Scope |
|---|---|
| [AUTH.md](AUTH.md) | Registration, login, password verification, token/session handshake |
| [MESSAGING.md](MESSAGING.md) | Sending/receiving real-time messages (ICBM), typing events, offline messages |
| [PRESENCE.md](PRESENCE.md) | Status, buddy arrive/depart, locate info, permit/deny, sessions & q-state |
| [CONTACTS.md](CONTACTS.md) | Feedbag (buddy list / address book), relationships, buddy art (BART) |

## What this codebase actually is

**This is NOT the old Python Escargot MSN server.** It is the shared
**Escargot 2.0 / NINA platform** ("NxServer", C#, .NET 10, product line "Open Hollerith").
The *core wire protocol is OSCAR* (AOL's FLAP/SNAC/TLV), and MSN/MSNP is served through a
protocol **gateway** ("Snailboat") which translates MSNP to the OSCAR core. From
`escargot-nxserver/README.md`:

> Escargot NxServer is an OSCAR-based modernization of the base NINA server which uses
> protocol gateways to also provide access to clients supporting TOC, WebAPI, P3, and
> MSNP -- all of which are in active development.

### Component map (directory → role)

| Directory | Role |
|---|---|
| `escargot-nxserver/` | Core FLAP/SNAC server. Hosts services: **BucP** (auth 0x0017), **BOS** (main session: ICBM, Feedbag, Buddy, Locate, PD, OService, Invite, UserLookup, ICQ, Translate), Admin, Advert, Alert, BART, Chat, ChatNav, ODir, ARS |
| `escargot-gateways-snailboat/` | **MSNP gateway** ("Escargot 2.0", replaces the Python server). Mostly skeleton in this dump — see holes below |
| `escargot-gateways-toc/`, `-webapi/`, `-tgp/`, `-aql/` | TOC, WIM/WebAPI (HTTP+JSON, `/auth/clientLogin`, `aim/startOSCARSession`), KDC/AUS, and P3/FDO gateways |
| `cool/` | "COOL" protocol libraries: `CoolFLAP` (framing), `CoolSNAC` (foodgroups, TLV models, constants), `CoolIMX` (federation), `CoolP3`, `CoolTIH`, `CoolUtils`, `CoolMSNP` (**empty stub**, see holes) |
| `microservices-usersauth/` (UAU) | Password verify/change only. Design rule: *may only answer true/false; never returns stored data* |
| `microservices-usersmasterfile/` (UMF) | User records, registration/activation, user details, lookups, **feedbag storage** (merged in, separate DB `_tb_ufb_*`) |
| `microservices-userswhiscer/` (UWH) | Sessions, q-state (aggregate presence state), tokens (BOS/SOS/EXT/SSO), notification queue |
| `microservices-usersbart/` (UBART) | Buddy art (icons/expressions) storage |
| `microservices-usersgroups/` (UGR) | Group chats — **skeleton only** (Program + QMI plumbing, no controllers) |
| `microservices-usersspaces/`, `-adtechcentral/`, `-contentfiles/`, `-discussionforums/` | Spaces social network (skeleton), ads, shared files, forums |
| `escargot-sas/` | "Sprawl Access Services": service discovery/enlistment, load-balancing, inter-network federation (IMX), aggregator reporting |
| `appservers-arstunnel/` | ARS tunnel for file transfer / direct-connect behind NAT |
| `platform-adqi/` | **ADQI**: shared models + HTTP clients ("Services/*Request") + DB layer (MySQL/Cassandra) + cache (Redis via `NetworkCache`/`MemCache`) + **QMI** pub/sub |
| `platform/` | Only SQL migration scripts (1.0→1.9). The actual `Platform/Deluxe`, `Platform/Configuration`, `Platform/Logging` projects are **missing** (see holes) |

### Shared conventions (needed to read any module)

- **SNAC addressing**: `(Foodgroup ushort, Subgroup ushort, Flags, ReqID uint, Data)` inside
  FLAP frames. Payloads are TLV chains: `(tag ushort, len ushort, value bytes)`.
  Constants live in `cool/CoolSNAC/Foodgroups/<Name>/<Name>Const.cs`; models decorated with
  `[Tlv(tag)]` attributes auto-encode/decode via `TlvChain.Encode/Decode`.
- **SAPI**: internal microservice HTTP API. Controllers return `SAPIResponse`
  (`Code`, `Response`) or `SAPIError` (`Code`, `ErrorName`, `ErrorMsg`, optional `LogMsg`).
  Error names are stable strings (e.g. `AUTH_ERR_LOGIN_FAIL`); user messages carry
  6-digit "Support Codes" which also serve as grep-able log anchors. Server code calls these
  via typed clients in `platform-adqi/Services/**/ *Request.cs`. Serialization: MessagePack
  (`[MessagePackObject(true)]` models).
- **QMI**: pub/sub message bus (publisher/subscriber pairs in every component's `QMI/`
  folder; channels in `platform-adqi/QMI/QmiConst.cs`, e.g. `NETWORK_SERVERS_CHANNEL`).
  Used for cross-server routing (ICBM to another BOSS, feedbag change fanout, session
  updates, SAS federation).
- **q-state**: per-user aggregate state (online flags, BOSS id, PD lists, buddies,
  permit mask) rebuilt by UWH and cached; the unit servers consult before routing anything.
- **BOSS**: the BOS server instance a user's session is pinned to; `SameBoss()` decides
  local delivery vs QMI broadcast.
- **Databases**: MySQL per bounded context: `users_auth` (`_tb_uau_*`), `uwh_sessions`
  (`_tb_uwh_*`), feedbag (`_tb_ufb_*`), `users_bart`, etc. Redis-backed `NetworkCache`
  ("db", "area", "key") and process-local `MemCache`.
- Usernames normalized via `CoolUtils.Users.Usernames.Normalize()`; max login length is
  96/97 chars (`varchar(97)` columns, `CoolConst.SYSTEM_LOGIN_MAX`).

## Missing source ("holes") — verified inventory

These are referenced by code in the dump but **do not exist anywhere in the tree**. Do not
invent their behavior; mark dependent behavior as unknown.

1. **`Platform/Deluxe`, `Platform/Configuration`, `Platform/Logging`** — referenced by every
   `.csproj` (e.g. `escargot-nxserver/Server/Server.csproj:33-40`). Contains `DxServer`,
   `DxNetwork`, `BackPorch`/`BosAuthorizer` (BOS reservation + login cookie issuance),
   `ClientClassifier`, `SecurityLog`, `DxTranslate`, `GenerateTicket`. Consequence: the
   **BOS login cookie format and reservation flow internals are unknown**.
2. **`cool/CoolMSNP`** — only the `.csproj` exists; it references `MSNPClient.cs` /
   `MSNPClient.Commands.cs` and a `Messaging` namespace (`PagedMessage`, used by
   `snailboat/Program.cs Maria()` for MSNP2P/CVR-style paged messages) that are absent.
3. **Snailboat internals** — `Program.cs` imports `Snailboat.Peers.Listeners`,
   `Snailboat.Services` (`EscargotServiceFactory`), `Snailboat.Tools` (`FeedbagTestTool`,
   `FormatTestTool`); none present. **The MSNP command handlers (VER/CVR/USR/CHG/MSG/…)
   are therefore entirely unavailable in this dump.**
4. **NxServer ICBM gaps** — `FgIcbmHandler` routes `ICBM__SIN_LIST_QUERY/RETRIEVE/DELETE`,
   `ICBM__NOTIFY_REQUEST`, `ICBM__SMS_INFO_QUERY` to methods that are not defined in the
   file, and imports `...ICBM.Rendezvous.RendezvousHandler` which exists nowhere. As
   shipped, `FgIcbmHandler.cs` **cannot compile** — the repo is a partial code drop
   (README: "it may not all be here as it is being added to the repo").
5. **NxServer docs** — README points to `docs/ROADMAP.md`, `docs/INSTRUCTIONS.md`,
   `docs/BUILD.md`; no `docs/` directory exists in `escargot-nxserver`.
6. **ADQI gaps** — `SAPI2/` dir exists but is empty of relevance; several referenced models
   (`UsersLogs.IPModel`, `EvilRequest`) exist only partially.

## `./msnclient` verdict (stale)

The 2021 Node.js client targets the **old Python Escargot** service: MSNP8/9 dialect
(`VER 0 MSNP9 CVR0`), MSN Passport 1.4 "TWN" auth against `https://msnmsgr.escargot.chat/login`
(header `Authorization: Passport1.4 ... sign-in=<login>,pwd=<password>`, token returned in
`from-PP='…'`), `USR <trid> TWN S <token>`, `SYN`/`CHG`, switchboard via `XFR … SB`,
`CAL`/`ANS`/`MSG`. None of these endpoints or flows appear in `escargot-codebase`; the new
MSNP path is the (missing) Snailboat gateway. **Use msnclient only as an MSNP wire-format
reference, never as a source of truth about the current server.** The public site
(`raw/somecontext.txt`) confirms current DNS bootstrap is the registry `Server` value
`ds.escargot.nina.chat`.
