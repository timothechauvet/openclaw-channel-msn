# openclaw-channel-msn

OpenClaw channel plugin that puts your agent on **MSN Messenger / Windows Live
Messenger**, via the [Escargot](https://escargot.chat/) revival service.

The plugin logs into Escargot as a regular MSN account (MSNP over TCP 1863 +
Passport 1.4 token auth over HTTPS) and bridges conversations to your OpenClaw
agent. Anyone on Escargot — whatever client they run — can add the bot as a
contact and chat with it.

## Supported clients (on the other end)

The bot speaks one MSNP dialect to the server; the server bridges all client
versions. Escargot's own support matrix applies to the humans chatting with
your bot:

| Client | Status |
|---|---|
| MSN Messenger 1–7.5 | Supported by Escargot |
| Windows Live Messenger 8 / '09 | Supported by Escargot (8.1.0178 / 8.5 recommended) |
| WLM '11 / '12 | Not yet supported by Escargot |

## Install

```bash
openclaw plugins install openclaw-channel-msn
# or for local development:
openclaw plugins install -l ./openclaw-channel-msn
```

## Configure

Add to your OpenClaw config:

```json
{
  "channels": {
    "msn": {
      "enabled": true,
      "email": "mybot@escargot.chat",
      "password": "hunter2",
      "displayName": "My Agent"
    }
  }
}
```

All options:

| Option | Default | Description |
|---|---|---|
| `email` | — | Escargot login. A bare username is normalized to `@escargot.chat` |
| `password` | — | Account password |
| `displayName` | agent name from `IDENTITY.md`, else `OC` | Friendly name shown to contacts |
| `server` | `msnmsgr.escargot.chat` | Notification/dispatch server (also try `ds.escargot.nina.chat`) |
| `port` | `1863` | Notification server port |
| `nexusUrl` | `https://msnmsgr.escargot.chat/login` | Passport 1.4 (TWN) login URL |
| `autoRegister` | `false` | Best-effort account creation on first start (see below) |
| `registerEmail` | login | Contact email used when auto-registering |
| `allowFrom` | everyone | Allowlist of MSN logins that may talk to the bot |
| `autoAcceptContacts` | `true` | Auto-allow people who add the bot, and add them back |

## Creating the bot account

Set `autoRegister: true` and the plugin will try to create the Escargot
account from just your configured username + password on startup (it drives
the signup form at `account.escargot.chat`, including the CSRF handshake).

**Caveat:** Escargot's signup ends with a Cloudflare Turnstile captcha. When
the captcha blocks automation — the common case — the plugin logs a clear
message and you should register once by hand at
<https://account.escargot.chat/register/> (choose the *PPN* account type).
Login then proceeds normally with the same credentials.

## Talk to the bot

1. Start the OpenClaw gateway; the log shows `MSN bot online as <login>`.
2. From any Escargot-connected MSN/WLM client, add `<login>` as a contact.
3. The bot auto-accepts and you can start chatting.

`openclaw msn-status` shows the current connection state.

## Development

```bash
npm install --ignore-scripts
npm run lint   # tsc --noEmit
npm test       # vitest
npm run build  # emit dist/
```

CI runs the same three steps on every push and pull request.

Protocol background lives in [`docs/escargot/`](docs/escargot/) —
reverse-engineering notes on the Escargot/NINA server (OSCAR core, auth,
messaging, presence, contacts) plus the constraints that shaped this
implementation. Agent contribution rules are in [`AGENTS.md`](AGENTS.md).

## License

MIT
