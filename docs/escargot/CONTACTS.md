# CONTACTS — Feedbag (address list), relationships, buddy art (BART)

Read [OVERVIEW.md](OVERVIEW.md) first. "Contacts" in OSCAR is the **Feedbag** (Server-Stored
Information / SSI): the unified buddy list + groups + permit/deny + prefs + BART references.
Old-style non-SSI buddy management lives in the Buddy foodgroup (see [PRESENCE.md](PRESENCE.md));
modern clients (and the MSN gateway) use Feedbag.

Primary files:
- Client wire: `escargot-nxserver/Server/Services/BOS/SNAC/Feedbag/FgFeedbagHandler.cs`
  (foodgroup FEEDBAG__ 0x0013), `FgFeedbagUtil.cs`, `Models/FgFeedbagItemChangeModel.cs`.
- Server engine: `escargot-nxserver/Server/Services/BOS/Presence/BosPresence.Feedbag.cs`.
- Storage (UMF): `microservices-usersmasterfile/Feedbag/Libraries/` (`FeedbagEntry.cs`,
  `FeedbagCache.cs`, `Relationships/RelationshipEntry.cs`, `RelationshipsBatch.cs`).
- Client for server→UMF: `platform-adqi/Services/UsersMasterfile/Feedbag/UserFeedbagRequest.cs`.
- Models: `platform-adqi/Models/UsersMasterfile/Feedbag/*` and
  `cool/CoolSNAC/Foodgroups/Feedbag/`.
- Buddy art: `microservices-usersbart/` (UBART) + `platform-adqi/Models/UsersBART/`.

---

## Feedbag item model

Two parallel models (deliberate — keep COOL free of ADQI dependency):
- **Transport**: `UserFeedbagItemModel` (`platform-adqi/.../Feedbag/UserFeedbagItemModel.cs`),
  MessagePack keys: `Name(0)`, `GroupID u16(1)`, `ItemID u16(2)`, `ClassID u16(3)`,
  `Attributes Dictionary<u16,byte[]>(4)`.
- **Wire**: `CoolSNAC.Foodgroups.Feedbag.Models.FeedbagItemModel` (TLV encode/decode).

A feedbag item is identified by `(GroupID, ItemID)` and typed by `ClassID`. Class IDs
(`FeedbagConst.FEEDBAG__CLASS_ID_*`): `BUDDY=0x00`, `GROUP=0x01`, `PERMIT=0x02`, `DENY=0x03`,
`PDINFO=0x04`, `BUDDY_PREFS=0x05`, `NONBUDDY=0x06`, `CLIENT_PREFS=0x09`, `ICON/BART=0x14`,
`ROOT_CREATOR=0x11`, `RB_ORDER=0x15`, `VANITY_INFO=0x1D`, `MDIR_DATA=0x20`,
`CUSTOM_EMOTICONS=0x24`, plus many UNCONFIRMED entries. `FEEDBAG__MAXSNACID=0x00D3`. The full
enumerated list is in `cool/CoolSNAC/Foodgroups/Feedbag/FeedbagConst.cs`.

Group `0x0000`/item `0x0000` conventionally = the master group ordering (`RB_ORDER`/root).

---

## FEEDBAG__ SNAC routes (foodgroup 0x0013)

`FgFeedbagHandler.SnacRoutes`:

| Subgroup | Const | Dir | Handler |
|---|---|---|---|
| 0x0001 | `ERR` | ↔ | `ProcErr` |
| 0x0002 | `RIGHTS_QUERY` | C→S | `ProcRightsQuery` |
| 0x0003 | `RIGHTS_REPLY` | S→C | `SendRightsReply` |
| 0x0004 | `QUERY` | C→S | `ProcQuery` (full download) |
| 0x0005 | `QUERY_IF_MODIFIED` | C→S | `ProcQueryIfModified` (delta by timestamp/count) |
| 0x0006 | `REPLY` | S→C | `SendReply` (the list) |
| 0x0007 | `USE` | C→S | `ProcUse` (activate SSI) |
| 0x0008 | `ITEM_INSERT` | ↔ | `ProcItemInsert` / `SendItemInsert` |
| 0x0009 | `ITEM_UPDATE` | ↔ | `ProcItemUpdate` / `SendItemUpdate` |
| 0x000A | `ITEM_DELETE` | ↔ | `ProcItemDelete` / `SendItemDelete` |
| 0x0011 | `CLUSTER_START` | C→S | transaction begin |
| 0x0012 | `CLUSTER_END` | C→S | transaction commit |

**Declared-but-disabled** (commented in `SnacRoutes`): `AUTH_BUDDY`, `AUTH_PRE_GRANT`,
`BUDDY_REMOVE_SELF(2)`, `AUTH_REQUEST_TO_HOST`, `AUTH_RESPOND_TO_HOST`,
`AUTH_IS_REQUIRED_QUERY`, `GET_ICQ_ALIAS_QUERY`, `REPORT_INTERACTION`. So **ICQ-style buddy
authorization and interaction reporting are present in constants but not yet wired**.

### RIGHTS_QUERY → capability negotiation
`ProcRightsQuery` reads optional TLV `FEEDBAG__RIGHTS_QUERY_TLV_TAGS_FLAGS (0x000B)` (u16) and
sets per-session capability booleans from `FEEDBAG__RIGHTS_QUERY_FLAGS`:
`INTERACTION_SUPPORTED`→`SupportsInteraction`, `AUTHORIZATION_SUPPORTED`→`SupportsAuthorization`,
`DOMAIN_SN_SUPPORTED`→`SupportsImxOns`, `ICQ_NUM_SUPPORTED`→`SupportsIcqUin`,
`SMS_NUM_SUPPORTED`→`SupportsSmsNum`, `ALIAS_ATTR_SUPPORTED`→`SupportsAliasAttr`,
`SMART_GROUPS_SUPPORTED`→`SupportsSmartGroups`, `PROGRESS_UPDATE_SUPPORTED`,
`PUSHED_ALIAS_SUPPORTED`. Flags ≥ 0x0200 are logged as unknown. These booleans then shape how
presence/user-info is encoded for that client (e.g. `SupportsImxOns` toggles ONS in
`BosPresenceUserInfo`).

### Item change flow
`ProcItemInsert/Update/Delete` share `ProcItemChange(conn, action, recvSNAC)`, which parses one
or more `FeedbagItemModel`s and applies them. Changes cluster between `CLUSTER_START` /
`CLUSTER_END` for atomic multi-item edits. Server persists via UMF and echoes the applied
insert/update/delete SNACs back (and to other of the user's connections).

---

## Server engine — `BosPresence.Feedbag` and UMF storage

`BosPresence.Feedbag.cs` (largest presence partial, ~1134 lines) bridges wire items to the
q-state buddy/permit/deny sets and to UMF. Server→UMF is via `UserFeedbagRequest`
(`base(AdqiConst.MICROSERVICE_UMF, "feedbag")`):
- `GetFeedbag(cached=true)` → `read`, URL `feedbag/{username}?cached=`, returns
  `UserFeedbagModel`.
- `ChangeItems(List<UserFeedbagChgItemReqModel>, serverID)` → `update`, URL
  `feedbag/{username}/items?server_id=`, body = change list, returns
  `List<UserFeedbagChgItemResModel>` (per-item status).

UMF storage: `FeedbagEntry` on table **`_tb_ufb_feedbag`** (separate feedbag DB) with
`Read(useCache, strictCache)`, `Update(feedbag, timeCheck)`, `Initialize()`. Change models:
`UserFeedbagChgItemReqModel`/`ResModel`, `UserFeedbagModifiedItemModel`,
`UserFeedbagModifiedQMsg` (QMI fanout of a change to the user's other sessions/servers).

**Relationships** (buddy authorization / notes / mutual-add) live in
**`_tb_ufb_feedbag_relationships`** via `RelationshipEntry.Create(auth, note)` and
`RelationshipsBatch` (`Feedbag/Libraries/Relationships/`). Models:
`RelationshipModel`, `RelationshipSchemaModel`. This is the storage backing the (currently
disabled) FEEDBAG auth-buddy SNACs — the data layer exists ahead of the wire handlers.

---

## Buddy art (BART) — UBART microservice + BOS BART service

Buddy icons, expressions, and misc stored items. Client wire is the separate **BART service**
(`escargot-nxserver/Server/Services/BART/SNAC/BART/FgBartHandler.cs`, foodgroup handling) and
BART references embedded in feedbag/presence via `BosPresence.Bart.cs`.

Storage: UBART (`microservices-usersbart/`), tables `_tb_ubart_*`
(`install/users_bart-2.0.0-init.sql`). REST (`Items/ItemsController.cs`):
- `PUT Items/query` — `BartQueryItemsModel` (list of `BartQueryItemModel`) → `List<BartItemModel>`.
  Re-checks `BART__FLAGS` (e.g. skips `BANNED`) to avoid needless DB lookups.
- `POST Items/upload` — `BartUploadModel` → stores a new art item, returns its BART ID/hash.

Models (`platform-adqi/Models/UsersBART/Items/`): `BartItemModel`, `BartQueryItemModel`,
`BartQueryItemsModel`, `BartQueryResultsModel`, `BartUploadModel`. Server-side request clients:
`platform-adqi/Services/UsersBART/Items/ItemQueryRequest.cs`, `ItemUploadRequest.cs`.

A BART item is content-addressed (hash) with a type/flags; the feedbag `BART` class item
(0x0014) and user-details `bart-info` (`UMF users/user/{username}/details/bart-info`) hold the
references clients advertise in presence so buddies know to fetch the icon.

---

## Interface quick-reference

| Direction | Endpoint / SNAC | Payload |
|---|---|---|
| Client→BOS | SNAC 0x0013/0x0004 (QUERY) | (none) → full feedbag REPLY |
| Client→BOS | 0x0013/0x0005 (QUERY_IF_MODIFIED) | `mod_time u32, item_count u16` → delta |
| Client→BOS | 0x0013/0x0008-0x000A | `FeedbagItemModel`(s) insert/update/delete |
| BOS→UMF | `GET feedbag/{username}?cached=` | `UserFeedbagModel` |
| BOS→UMF | `PUT feedbag/{username}/items?server_id=` | change list → per-item results |
| Client→BART | BART foodgroup query | request icon by BART ID/hash |
| BOS→UBART | `PUT ubart/Items/query` | `BartQueryItemsModel` → `BartItemModel[]` |
| Client→UBART (upload path) | `POST ubart/Items/upload` | `BartUploadModel` |
| BOS→UMF | `PUT users/user/{username}/details/bart-info` | advertise icon refs |

## Holes in CONTACTS knowledge
- **Buddy authorization / interaction reporting**: FEEDBAG `AUTH_*` and `REPORT_INTERACTION`
  SNACs are declared but commented out in the router; the relationship *storage* exists
  (`_tb_ufb_feedbag_relationships`) but the request/response wire flow is not active in this
  dump. Do not assume auth-required buddies work end-to-end.
- Full `UserFeedbagModel` shape and the exact TLV attribute tags per feedbag class are in
  `cool/CoolSNAC/Foodgroups/Feedbag/` (present) but not exhaustively transcribed here — read
  `FeedbagConst.cs` for the authoritative attribute/class tables.
- **Groups microservice** (UGR, persistent group chats/circles) is a skeleton (no controllers),
  so group-chat contact management beyond feedbag groups is unavailable.
- MSN contact-list semantics (allow/block/reverse lists, ADL/RML) are handled by the missing
  **Snailboat** gateway translating to Feedbag/PD — not present in this dump.
