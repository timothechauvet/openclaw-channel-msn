import { Socket } from "node:net";
import { EventEmitter } from "node:events";
import {
  MsnParser,
  formatCommand,
  formatPayloadCommand,
  parseMessagePayload,
  buildTextMessagePayload,
  decodeName,
  type MsnCommand,
} from "./protocol.js";

/**
 * A switchboard (SB) session — MSNP's per-conversation server. The
 * notification server hands out an SB address + auth key either when we ask
 * for one (XFR SB, "call" mode) or when someone messages us (RNG, "answer"
 * mode).
 *
 * Events: "message" {from, name, text}, "typing" {from}, "joined" {who},
 * "left" {who}, "closed", "error" (Error).
 */
export interface SwitchboardOptions {
  host: string;
  port: number;
  /** Our own login (passport). */
  login: string;
  /** CKI auth key from RNG or XFR. */
  key: string;
  /** RNG session id — presence of this selects "answer" mode. */
  sessionId?: string;
  /** Peer to invite in "call" mode. */
  callTarget?: string;
  /** Close the session after this long without traffic. */
  idleTimeoutMs?: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export class Switchboard extends EventEmitter {
  private socket: Socket | null = null;
  private parser = new MsnParser();
  private trid = 0;
  private ready = false;
  private queue: string[] = [];
  private closed = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private opts: SwitchboardOptions) {
    super();
  }

  /** Connect and authenticate. Resolves once the TCP connection is up. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      this.socket = socket;
      socket.setNoDelay(true);

      socket.connect(this.opts.port, this.opts.host, () => {
        if (this.opts.sessionId) {
          // Answer an incoming RNG: joins the existing session.
          this.write(
            formatCommand(
              "ANS",
              this.nextTrid(),
              this.opts.login,
              this.opts.key,
              this.opts.sessionId,
            ),
          );
        } else {
          this.write(formatCommand("USR", this.nextTrid(), this.opts.login, this.opts.key));
        }
        resolve();
      });

      socket.on("data", (chunk) => {
        this.touchIdle();
        for (const cmd of this.parser.feed(chunk)) this.handle(cmd);
      });
      socket.on("error", (err) => {
        this.emit("error", err);
        reject(err);
        this.close();
      });
      socket.on("close", () => this.close());
      this.touchIdle();
    });
  }

  /** Send a text message. Queued until the peer has joined the session. */
  sendText(text: string): void {
    if (this.closed) throw new Error("Switchboard session is closed");
    if (!this.ready) {
      this.queue.push(text);
      return;
    }
    this.write(
      formatPayloadCommand("MSG", [this.nextTrid(), "N"], buildTextMessagePayload(text)),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.socket?.destroy();
    this.socket = null;
    this.emit("closed");
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private handle(cmd: MsnCommand): void {
    switch (cmd.verb) {
      case "USR":
        // USR <trid> OK <login> <name> — authenticated; now invite the peer.
        if (cmd.args[1] === "OK" && this.opts.callTarget) {
          this.write(formatCommand("CAL", this.nextTrid(), this.opts.callTarget));
        }
        break;
      case "ANS":
        // ANS <trid> OK — joined an existing session; peers are already here.
        if (cmd.args[1] === "OK") this.markReady();
        break;
      case "IRO": {
        // IRO <trid> <index> <total> <login> <name> — roster of present peers.
        const who = cmd.args[3];
        if (who) this.emit("joined", who);
        this.markReady();
        break;
      }
      case "JOI": {
        // JOI <login> <name> — invited peer arrived; flush queued messages.
        const who = cmd.args[0];
        if (who) this.emit("joined", who);
        this.markReady();
        break;
      }
      case "BYE": {
        const who = cmd.args[0];
        if (who) this.emit("left", who);
        break;
      }
      case "MSG": {
        // MSG <login> <urlencoded name> <len> + MIME payload
        const from = cmd.args[0] ?? "";
        const name = decodeName(cmd.args[1] ?? "");
        const parsed = parseMessagePayload(cmd.payload ?? Buffer.alloc(0));
        if (parsed.kind === "text") this.emit("message", { from, name, text: parsed.text });
        else if (parsed.kind === "typing") this.emit("typing", { from });
        break;
      }
      case "OUT":
        this.close();
        break;
      default:
        // 2xx/5xx error codes or unhandled commands — surface hard failures.
        if (/^\d{3}$/.test(cmd.verb)) {
          this.emit("error", new Error(`Switchboard error ${cmd.verb}`));
        }
        break;
    }
  }

  private markReady(): void {
    if (this.ready) return;
    this.ready = true;
    const pending = this.queue;
    this.queue = [];
    for (const text of pending) this.sendText(text);
  }

  private write(data: string | Buffer): void {
    this.socket?.write(data);
    this.touchIdle();
  }

  private nextTrid(): number {
    return ++this.trid;
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => this.close(),
      this.opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
    this.idleTimer.unref?.();
  }
}
