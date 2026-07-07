# MESSAGING — Real-time messages (ICBM), events, offline delivery

Read [OVERVIEW.md](OVERVIEW.md) first. Instant messaging uses the OSCAR **ICBM__** foodgroup
(0x0004) on the BOS service. Primary files:
- `escargot-nxserver/Server/Services/BOS/SNAC/ICBM/FgIcbmHandler.cs` — SNAC encode/decode.
- `.../ICBM/FgIcbmRouter.cs` — delivery decisions (self / bot / IMX / offline / local / remote).
- `.../ICBM/FgIcbmUtil.cs` — default whisper params, evil checks, interaction tracking.
- `.../ICBM/PseudoBots/*` — server-side bot accounts (OP, IM, IMX, SystemMsg).
- Models & constants: `cool/CoolSNAC/Foodgroups/ICBM/`.

> **Caveat:** As dumped, `FgIcbmHandler.cs` references a `Rendezvous.RendezvousHandler`
> namespace and `ProcSin*`/`ProcNotifyRequest`/`ProcSmsInfoQuery` methods that are not
> present. Those routes are declared but their implementations are missing (see holes).

---

## SNAC routes (`FgIcbmHandler.SnacRoutes`, foodgroup 0x0004)

| Subgroup | Const | Dir | Handler / status |
|---|---|---|---|
| 0x0001 | `ICBM__ERR` | ↔ | `ProcErr` |
| 0x0002 | `ICBM__PARAMETERS_ADD` | C→S | `ProcParametersAdd` |
| 0x0003 | `ICBM__PARAMETERS_DEL` | C→S | `ProcParametersDel` |
| 0x0004 | `ICBM__PARAMETERS_QUERY` | C→S | `ProcParametersQuery` |
| 0x0005 | `ICBM__PARAMETERS_REPLY` | S→C | `SendParametersReply` |
| 0x0006 | `ICBM__CHANNEL_MSG_TO_HOST` | C→S | `ProcChannelMsgToHost` (send a message) |
| 0x0007 | `ICBM__CHANNEL_MSG_TO_CLIENT` | S→C | `SendChannelMsgToClient` (deliver a message) |
| 0x0008 | `ICBM__EVIL_REQUEST` | C→S | `ProcEvilRequest` (warn) |
| 0x0009 | `ICBM__EVIL_REPLY` | S→C | `SendEvilReply` |
| 0x000B | `ICBM__CLIENT_ERR` | ↔ | `ProcClientErr` / `SendClientErr` |
| 0x000C | `ICBM__HOST_ACK` | S→C | `SendHostAck` |
| 0x0014 | `ICBM__CLIENT_EVENT` | ↔ | `ProcClientEvent` / `SendClientEvent` (typing) |
| 0x0016 | `ICBM__SIN_LIST_QUERY` | C→S | route declared, **impl missing** |
| 0x0017 | `ICBM__SIN_RETRIEVE` | C→S | route declared, **impl missing** |
| 0x0018 | `ICBM__SIN_DELETE` | C→S | route declared, **impl missing** |
| 0x0018+ | `ICBM__NOTIFY_REQUEST`, `ICBM__SMS_INFO_QUERY` | C→S | route declared, **impl missing** |

All handlers require `SERVICE_LEVEL_ONLINE` except params (`>= SYNC_RIGHTS`) and err.
Every handler opens with `ClientAnalytics.SnacUsage(conn, "<support code>", fg, sub)` tracing.

---

## Whisper parameters (rate/size limits per channel)

`ICBM__PARAMETERS_ADD` payload is a fixed 0x10 bytes:
`channel u16 | flags u32 | maxInLen u16 | maxSrcEvil u16 | maxDstEvil u16 | minInterval u32`.
Stored per channel via `clientConn.UserSession.SetWhisperParams(channel, IcbmParametersModel)`;
`channel==0` sets the default slot. Slot cap: `CoolConst.WHISPER_MAX_SLOTS` (+ICQ channel).
`PARAMETERS_QUERY` → `PARAMETERS_REPLY` echoes `WHISPER_MAX_SLOTS` and `FgIcbmUtil.DefaultParams`.
`PARAMETERS_DEL` resets a channel to default (channels ≤ ICQ) or clears it.

## Channels (`SNACConst.ICBM__CHANNELS`)
`IM=0x0001`, `RENDEZVOUS=0x0002`, `MIME=0x0003`, `ICQ=0x0004`, `COBROWSER=0x0005`,
`SIP`, `GAME=0x000D`. Only **IM**, **RENDEZVOUS**, and **SIP** are handled; others return
`ICBM__CLIENT_ERRORS.UNSUPPORTED_CHANNEL`.

---

## Sending a message — `ProcChannelMsgToHost` (0x0006)

Header parse: `cookie u64 | channel u16 | u8 nameLen | receiver(name) | <TLV chain>`.
Receiver normalized with `Usernames.Normalize(..., "any", KEEP_DOLLAR)`.

Top-level TLVs (`TlvChain.DecodeUnique`):
`IM_DATA(0x0002)`, `REQ_HOST_ACK(0x0003)`, `AUTO_RESPONSE(0x0004)`, `RV_DATA(0x0005)`,
`STORE(0x0006)` (offline), `AVATAR_INFO(0x0008)`, `WANT_AVATAR(0x0009)`,
`CLIENT_FLAGS(0x001F)`, plus WIM `METADATA_TYPE`/`METADATA_DATA`.

Processing:
1. **Limited-account gate**: if `NxConfig.UsersEnforceLimited` and channel != IM and
   `UserQState.IsLimited`, send a system-msg pointer + `ERROR__CODE_REQUEST_DENIED`.
2. Build `IcbmMsgModel { Cookie, Channel, MsgUuid=GUID }`.
3. Per-channel body:
   - **IM** → `IcbmMsgImDataModelEx().FromData(imData)`; sets `RemoteInstanceNum`; if sender
     session `!SupportsHtmlMessages`, forces `HtmlEncoded=false`.
   - **RENDEZVOUS** → `RendezvousHandler.ParseRequest` then by `MsgType`:
     `PROPOSE`/`ACCEPT` → `VerifyRequest` + `FixAddresses` (ARS proxying is **PowerTools/
     supporter-only**; non-supporters get a notice + `REQUEST_DENIED`); `CANCEL` →
     `CancelRequest`. (RendezvousHandler itself is missing from the dump.)
   - **SIP** → parsed as RV (marked TODO/incomplete).
   - default → log + `UNSUPPORTED_CHANNEL` client error.
4. If neither `Im` nor `Rv` assembled → `BUSTED_ICBM_PAYLOAD`.
5. Flags: `REQ_HOST_ACK`→`ReqHostAck`; `AUTO_RESPONSE`→`AutoResponse`; whisper
   `WantEvents`→`WantsEvents`; `STORE`→`Store` (only IM is actually storable; others logged);
   avatar info validated via `IcbmUtil.IsValidAvatarInfo`; WIM metadata; 4-byte client flags.
6. **Route**: `routed = await FgIcbmRouter.MsgToUser(conn, receiver, reqID, icbmMsg)`.
   If `routed && ReqHostAck` → `SendHostAck` (cookie, channel, receiver, MsgUuid).

Exception→SNAC error mapping: `RendezvousException`/`TlvException` → `BUSTED_SNAC_PAYLOAD`;
`BosPresenceException` → `NOT_LOGGED_ON` + `ICBM__ERROR_SUBCODE_REMOTE_IM_OFF`;
`IcbmException` → its own `ErrorNo`/`SubCode`.

---

## Routing decisions — `FgIcbmRouter.MsgToUser` (returns true = locally acked)

Order of destinations:
1. **Self** (`sender == receiver`) → echo via `SendChannelMsgToClient`, return true.
2. **Pseudo-bot** (`PseudoBotRouter.IsPseudoBot(receiver)`, matched by name) →
   `PseudoBotRouter.Handle`; disallowed → `NOT_LOGGED_ON`. Bots: OP (`op`, PowerTools
   commands: broadcast/bump/notice/sessions/suspend/thread/test), IM, IMX, SystemMsg.
3. **Interaction check** `BosPresence.CanInteract(qSender, receiver, checkReverse, isImx)` —
   fails → `NOT_LOGGED_ON` + `REMOTE_IM_OFF`.
4. **IMX / federation** (`Usernames.IsImx(receiver)`) → publish over QMI
   (`QmiPubUsersBosUser.IcbmMessage`, node = `Usernames.ImxNode`), return **false** (ack/error
   come back async over QMI, handled by SAS/IMX). Legacy name mapping done by SAS.
5. Load receiver q-state (`QStateMaster.Read`); null → user doesn't exist → `REMOTE_IM_OFF`.
6. **Permit/deny bitmask** (bidirectional): `sender.Flags & receiver.PermitMask` and reverse
   must be non-zero (see [PRESENCE.md](PRESENCE.md) PD). Fail → `REMOTE_IM_OFF`.
7. **Offline** (`receiver.Flags is null or 0`): if `receiver.HasOfflineIm && icbmMsg.Store`
   → `MsgToOffline` (stores OIM, returns true); else `OFFLINE_IM_NOT_ACCEPTED`.
8. **Online**: if `!SameBoss(sender.BossID, receiver.BossID)` (or 0/unknown) → QMI broadcast
   to the receiver's BOSS, return false; else local `MsgToClient`.

`MsgToClient(qSender, qReceiver, …)` re-checks interaction, parental controls, offline; finds
`SessionsMaster.UsernameConnections(receiver,"bos")` (route failure if none),
`FgIcbmUtil.AddEvilable(receiver, sender)` (enables warns), then `SendChannelMsgToClient` to
every connection (multi-connection fanout).

---

## Delivering a message — `SendChannelMsgToClient` (0x0007)

Builds sender info via `BosPresenceUserInfo.BuddyInfo(qSender, Basic, !SupportsImxOns)`.
**HTML↔plaintext conversion** when sender/receiver HTML support differs: HTML→text via
`AolRtfData.VisibleText`, text→HTML via `AolRtfData.Htmlify` (charset from
`IcbmUtil.ConvertImEncoding`, `unicode-2-0` forces Unicode flag). Wire payload:
`cookie u64 | channel u16 | pstr8 senderFormat | u16 evil | TLV(userInfo) | TLV(message)`.
`ReqID = null` (server-oriented).

## Typing / client events — `ICBM__CLIENT_EVENT` (0x0014)
`ProcClientEvent` parses `cookie u64 | channel u16 | pstr8 target | u16 event`; validates
channel and event against `ICBM__CHANNELS`/`ICBM__EVENTS`; routes via
`FgIcbmRouter.ClientEventToUser` (self/bot are no-ops; QMI vs local by shared-BOSS).
`SendClientEvent` emits to receiver.

## Warnings (evil) — `ICBM__EVIL_REQUEST` (0x0008)
`ProcEvilRequest`: `flags u16 | pstr8 target`; anonymity flag
`ICBM__EVIL_REQUEST_FLAG_ANONYMOUS`. Guarded by `FgIcbmUtil.CanEvil(sender,target)` (must have
interacted). Calls `EvilRequest().Send(EvilRequestModel)`; reply carries `Delta` + new `Total`.

## Host acks & offline
`SendHostAck` (0x000C) confirms delivery: local = now, remote = async over QMI, IMX = async.
`MsgToOffline` persists an OIM when the target allows it and the message set `Store`.

## Cross-server QMI handlers (`FgIcbmRouter`)
`QHandlerMsg`, `QHandlerErr`, `QHandlerHostAck`, `QHandlerClientEvent` consume inbound
`UserIcbm*QMsg` (`platform-adqi/Models/UsersMessages/ICBM/`) when a message was published to
this server's BOSS from elsewhere, then deliver locally / send host-ack back.

## Holes in MESSAGING knowledge
- **Rendezvous** (`.../ICBM/Rendezvous/RendezvousHandler`) file-transfer/direct-connect/ARS
  logic is entirely missing; only its call sites and PowerTools gating are visible.
- **SIN / NOTIFY / SMS** ICBM subgroups are routed but unimplemented in the dump.
- **MSNP messaging** (Snailboat's `MSG`/switchboard translation to ICBM) is missing; the old
  `msnclient` (switchboard `XFR SB`/`CAL`/`ANS`/`MSG`) reflects the retired Python server only.
- **Offline-IM storage backend** and exact `IcbmMsgImDataModelEx` byte layout are in
  `CoolSNAC` models / missing services — treat multi-part reassembly (`@TODO` in code) as
  unspecified.
