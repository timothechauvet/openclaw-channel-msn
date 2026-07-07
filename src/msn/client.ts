import { Socket } from "node:net";
import { EventEmitter } from "node:events";
import {
  MsnParser,
  formatCommand,
  formatChallengeReply,
  encodeName,
  decodeName,
  type MsnCommand,
} from "./protocol.js";
import { fetchPassportToken, PassportAuthError } from "./passport.js";
import { Switchboard } from "./switchboard.js";

export interface MsnLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

export interface MsnClientOptions {
  login: string;
  password: string;
  displayName?: string;
  server: string;
  port: number;
  nexusUrl: string;
  /** Auto-allow people who add the bot to their contact list. */
  autoAcceptContacts: boolean;
  logger?: MsnLogger;
}

export interface IncomingMsnMessage {
  from: string;
  name: string;
  text: string;
}

const PING_INTERVAL_MS = 50_000;
const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;
const PROTOCOL = "MSNP8";

/**
 * MSN notification-server client for the Escargot service.
 *
 * Handshake (MSNP8/TWN): VER → CVR → USR TWN I → (XFR NS redirect?) →
 * Passport 1.4 token over HTTPS → USR TWN S <token> → USR OK → SYN + CHG NLN.
 * Conversations happen on separate switchboard connections (RNG inbound,
 * XFR SB outbound).
 *
 * Events: "message" (IncomingMsnMessage), "typing" {from}, "connected",
 * "disconnected" {reason}, "contactAdded" {login, name}, "error" (Error).
 */
export class MsnClient extends EventEmitter {
  private socket: Socket | null = null;
  private parser = new MsnParser();
  private trid = 0;
  private stopped = false;
  private connected = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = RECONNECT_BASE_MS;
  private startResolve: (() => void) | null = null;
  private startReject: ((err: Error) => void) | null = null;
  /** Pending XFR SB requests keyed by trid. */
  private pendingSbRequests = new Map<
    number,
    { resolve: (sb: Switchboard) => void; reject: (err: Error) => void; target: string }
  >();
  /** Open switchboards keyed by peer login. */
  private switchboards = new Map<string, Switchboard>();
  private log: MsnLogger;

  constructor(private opts: MsnClientOptions) {
    super();
    this.log = opts.logger ?? {
      info: (m) => console.log(`[msn] ${m}`),
      warn: (m) => console.warn(`[msn] ${m}`),
      error: (m) => console.error(`[msn] ${m}`),
    };
  }

  /** Connect and log in. Resolves after USR OK + presence set. */
  start(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
      this.connect(this.opts.server, this.opts.port);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const sb of this.switchboards.values()) sb.close();
    this.switchboards.clear();
    if (this.socket && this.connected) {
      this.socket.write(formatCommand("OUT"));
    }
    this.socket?.destroy();
    this.socket = null;
    this.connected = false;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Send a text message, reusing or establishing a switchboard session. */
  async sendText(to: string, text: string): Promise<void> {
    const peer = to.toLowerCase();
    let sb = this.switchboards.get(peer);
    if (!sb || sb.isClosed) {
      sb = await this.requestSwitchboard(peer);
    }
    sb.sendText(text);
  }

  // --- connection plumbing ---

  private connect(host: string, port: number): void {
    this.parser = new MsnParser();
    const socket = new Socket();
    this.socket = socket;
    socket.setNoDelay(true);

    socket.connect(port, host, () => {
      this.log.info(`Connected to notification server ${host}:${port}`);
      this.write(formatCommand("VER", this.nextTrid(), PROTOCOL, "CVR0"));
    });

    socket.on("data", (chunk) => {
      for (const cmd of this.parser.feed(chunk)) {
        this.handle(cmd).catch((err) => {
          this.log.error(`Error handling ${cmd.verb}: ${err}`);
          this.emit("error", err instanceof Error ? err : new Error(String(err)));
        });
      }
    });

    socket.on("error", (err) => {
      this.log.error(`Notification socket error: ${err.message}`);
    });

    socket.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (this.stopped) return;
      if (wasConnected) this.emit("disconnected", { reason: "connection lost" });
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.log.warn(`Reconnecting in ${Math.round(delay / 1000)}s`);
    const timer = setTimeout(() => {
      if (!this.stopped) this.connect(this.opts.server, this.opts.port);
    }, delay);
    timer.unref?.();
  }

  private async handle(cmd: MsnCommand): Promise<void> {
    switch (cmd.verb) {
      case "VER":
        this.write(
          formatCommand(
            "CVR",
            this.nextTrid(),
            "0x0409",
            "winnt",
            "6.2",
            "i386",
            "MSNMSGR",
            "8.1.0178",
            "msmsgs",
            this.opts.login,
          ),
        );
        break;

      case "CVR":
        this.write(formatCommand("USR", this.nextTrid(), "TWN", "I", this.opts.login));
        break;

      case "XFR":
        if (cmd.args[1] === "NS") {
          // Dispatch server redirect: reconnect to the real notification server.
          const [host, port] = (cmd.args[2] ?? "").split(":");
          this.log.info(`Redirected to notification server ${cmd.args[2]}`);
          this.socket?.removeAllListeners("close");
          this.socket?.destroy();
          if (host) this.connect(host, parseInt(port ?? "1863", 10) || 1863);
        } else if (cmd.args[1] === "SB") {
          // XFR <trid> SB <host:port> CKI <key>
          this.resolveSbRequest(cmd);
        }
        break;

      case "USR":
        if (cmd.args[1] === "TWN" && cmd.args[2] === "S") {
          const challenge = cmd.args.slice(3).join(" ");
          try {
            const token = await fetchPassportToken({
              nexusUrl: this.opts.nexusUrl,
              login: this.opts.login,
              password: this.opts.password,
              challenge,
            });
            this.write(formatCommand("USR", this.nextTrid(), "TWN", "S", token));
          } catch (err) {
            this.fatal(err instanceof Error ? err : new Error(String(err)));
          }
        } else if (cmd.args[1] === "OK") {
          this.log.info(`Logged in as ${cmd.args[2]}`);
          this.write(formatCommand("SYN", this.nextTrid(), "0"));
          if (this.opts.displayName) {
            this.write(
              formatCommand(
                "REA",
                this.nextTrid(),
                this.opts.login,
                encodeName(this.opts.displayName),
              ),
            );
          }
          this.write(formatCommand("CHG", this.nextTrid(), "NLN", "0"));
          this.onOnline();
        }
        break;

      case "CHL":
        // Server liveness challenge — must answer or get dropped.
        this.write(formatChallengeReply(this.nextTrid(), cmd.args[1] ?? ""));
        break;

      case "ADD": {
        // ADD <trid|0> <list> <ver> <login> <name> — RL means someone added us.
        if (cmd.args[1] === "RL") {
          const login = cmd.args[3] ?? "";
          const name = decodeName(cmd.args[4] ?? login);
          this.log.info(`Added by ${login}`);
          this.emit("contactAdded", { login, name });
          if (this.opts.autoAcceptContacts && login) {
            // Allow their messages and add them back so both sides see presence.
            this.write(formatCommand("ADD", this.nextTrid(), "AL", login, login));
            this.write(formatCommand("ADD", this.nextTrid(), "FL", login, login));
          }
        }
        break;
      }

      case "RNG": {
        // RNG <sessid> <host:port> CKI <key> <caller> <callerName>
        const sessionId = cmd.args[0] ?? "";
        const [host, port] = (cmd.args[1] ?? "").split(":");
        const key = cmd.args[3] ?? "";
        const caller = (cmd.args[4] ?? "").toLowerCase();
        if (!host || !caller) break;
        this.log.info(`Incoming chat from ${caller}`);
        const sb = new Switchboard({
          host,
          port: parseInt(port ?? "1863", 10) || 1863,
          login: this.opts.login,
          key,
          sessionId,
        });
        this.adoptSwitchboard(caller, sb);
        sb.connect().catch((err) => this.log.error(`Failed to answer RNG: ${err}`));
        break;
      }

      case "OUT":
        // Server-initiated logout (e.g. same account signed in elsewhere).
        this.log.warn(`Server closed the session (OUT ${cmd.args[0] ?? ""})`);
        this.stopped = true;
        this.socket?.destroy();
        this.emit("disconnected", { reason: `OUT ${cmd.args[0] ?? ""}` });
        break;

      case "911":
        this.fatal(new PassportAuthError("Login rejected (911): wrong email or password"));
        break;

      default:
        break;
    }
  }

  private onOnline(): void {
    this.connected = true;
    this.reconnectDelay = RECONNECT_BASE_MS;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.socket && !this.socket.destroyed) this.socket.write("PNG\r\n");
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
    this.emit("connected");
    if (this.startResolve) {
      this.startResolve();
      this.startResolve = null;
      this.startReject = null;
    }
  }

  private fatal(err: Error): void {
    this.log.error(err.message);
    if (this.startReject) {
      this.stopped = true; // don't reconnect-loop on bad credentials
      this.startReject(err);
      this.startResolve = null;
      this.startReject = null;
      this.socket?.destroy();
      return;
    }
    this.emit("error", err);
  }

  // --- switchboards ---

  private adoptSwitchboard(peer: string, sb: Switchboard): void {
    this.switchboards.get(peer)?.close();
    this.switchboards.set(peer, sb);
    sb.on("message", (msg: IncomingMsnMessage) => this.emit("message", msg));
    sb.on("typing", (info: { from: string }) => this.emit("typing", info));
    sb.on("closed", () => {
      if (this.switchboards.get(peer) === sb) this.switchboards.delete(peer);
    });
    sb.on("error", (err: Error) => this.log.warn(`Switchboard(${peer}): ${err.message}`));
  }

  private requestSwitchboard(target: string): Promise<Switchboard> {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.socket) {
        reject(new Error("MSN client is not connected"));
        return;
      }
      const trid = this.nextTrid();
      this.pendingSbRequests.set(trid, { resolve, reject, target });
      this.write(formatCommand("XFR", trid, "SB"));
      const timer = setTimeout(() => {
        if (this.pendingSbRequests.delete(trid)) {
          reject(new Error("Timed out waiting for switchboard (XFR SB)"));
        }
      }, 15_000);
      timer.unref?.();
    });
  }

  private resolveSbRequest(cmd: MsnCommand): void {
    // XFR <trid> SB <host:port> CKI <key>
    const trid = parseInt(cmd.args[0] ?? "", 10);
    const pending = this.pendingSbRequests.get(trid);
    if (!pending) return;
    this.pendingSbRequests.delete(trid);

    const [host, port] = (cmd.args[2] ?? "").split(":");
    const key = cmd.args[4] ?? "";
    if (!host || !key) {
      pending.reject(new Error(`Malformed XFR SB response: ${cmd.args.join(" ")}`));
      return;
    }
    const sb = new Switchboard({
      host,
      port: parseInt(port ?? "1863", 10) || 1863,
      login: this.opts.login,
      key,
      callTarget: pending.target,
    });
    this.adoptSwitchboard(pending.target, sb);
    sb.connect()
      .then(() => pending.resolve(sb))
      .catch((err) => pending.reject(err instanceof Error ? err : new Error(String(err))));
  }

  private write(data: string | Buffer): void {
    this.socket?.write(data);
  }

  private nextTrid(): number {
    return ++this.trid;
  }
}
