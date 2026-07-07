import { createHash } from "node:crypto";

/**
 * MSNP wire protocol primitives shared by the notification and switchboard
 * connections. Commands are space-separated tokens terminated by \r\n.
 * "Payload commands" carry a trailing byte-length argument followed by that
 * many raw bytes (no terminator).
 *
 * Dialect: MSNP8 as served by Escargot (see docs/escargot/ and the legacy
 * msnclient reference). All MSN Messenger / WLM client versions interoperate
 * with this dialect server-side, so the bot only needs to speak one.
 */

export interface MsnCommand {
  verb: string;
  args: string[];
  payload?: Buffer;
}

/** Server→client commands whose last argument is a payload byte length. */
const PAYLOAD_VERBS = new Set(["MSG", "UBX", "UBN", "IPG", "NOT", "GCF", "PAG"]);

/**
 * Incremental MSNP command parser. Feed raw socket chunks, get complete
 * commands (with payloads reassembled across chunk boundaries).
 */
export class MsnParser {
  private buffer: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer): MsnCommand[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const commands: MsnCommand[] = [];

    for (;;) {
      const eol = this.buffer.indexOf("\r\n");
      if (eol === -1) break;

      const line = this.buffer.subarray(0, eol).toString("utf-8");
      const tokens = line.split(" ").filter((t) => t.length > 0);
      if (tokens.length === 0) {
        this.buffer = this.buffer.subarray(eol + 2);
        continue;
      }

      const verb = tokens[0]!;
      const args = tokens.slice(1);

      if (PAYLOAD_VERBS.has(verb)) {
        const len = parseInt(args[args.length - 1] ?? "", 10);
        if (Number.isNaN(len) || len < 0) {
          // Malformed length; treat as plain command to avoid stalling.
          this.buffer = this.buffer.subarray(eol + 2);
          commands.push({ verb, args });
          continue;
        }
        const start = eol + 2;
        if (this.buffer.length < start + len) break; // wait for more data
        const payload = this.buffer.subarray(start, start + len);
        this.buffer = this.buffer.subarray(start + len);
        commands.push({ verb, args, payload: Buffer.from(payload) });
      } else {
        this.buffer = this.buffer.subarray(eol + 2);
        commands.push({ verb, args });
      }
    }

    return commands;
  }
}

/** Serialize a plain (non-payload) command line. */
export function formatCommand(verb: string, ...args: (string | number)[]): string {
  return [verb, ...args.map(String)].join(" ") + "\r\n";
}

/** Serialize a client payload command (MSG/QRY): header line + raw payload. */
export function formatPayloadCommand(
  verb: string,
  args: (string | number)[],
  payload: string | Buffer,
): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf-8") : payload;
  const header = [verb, ...args.map(String), body.length].join(" ") + "\r\n";
  return Buffer.concat([Buffer.from(header, "utf-8"), body]);
}

/** Official MSN Messenger client credentials for CHL/QRY server pings. */
export const QRY_PRODUCT_ID = "msmsgs@msnmsgr.com";
const QRY_PRODUCT_KEY = "Q1P7W2E4J9R8U3S5";

/** Answer a server CHL challenge: MD5 hex of challenge + product key. */
export function challengeResponse(challenge: string): string {
  return createHash("md5").update(challenge + QRY_PRODUCT_KEY).digest("hex");
}

/** QRY is a payload command whose body is the 32-char hash. */
export function formatChallengeReply(trid: number, challenge: string): Buffer {
  return formatPayloadCommand("QRY", [trid, QRY_PRODUCT_ID], challengeResponse(challenge));
}

// --- Switchboard MSG payloads (MIME) ---

export type ParsedMessage =
  | { kind: "text"; text: string }
  | { kind: "typing" }
  | { kind: "other"; contentType: string };

/** Parse the MIME payload of a switchboard MSG command. */
export function parseMessagePayload(payload: Buffer): ParsedMessage {
  const raw = payload.toString("utf-8");
  const sep = raw.indexOf("\r\n\r\n");
  const headerBlock = sep === -1 ? raw : raw.slice(0, sep);
  const body = sep === -1 ? "" : raw.slice(sep + 4);

  let contentType = "";
  for (const line of headerBlock.split("\r\n")) {
    const m = /^Content-Type:\s*([^;]+)/i.exec(line);
    if (m) contentType = m[1]!.trim().toLowerCase();
  }

  if (contentType === "text/plain") return { kind: "text", text: body };
  if (contentType === "text/x-msmsgscontrol") return { kind: "typing" };
  return { kind: "other", contentType };
}

/** Build the MIME payload for an outgoing plain-text message. */
export function buildTextMessagePayload(text: string): string {
  return (
    "MIME-Version: 1.0\r\n" +
    "Content-Type: text/plain; charset=UTF-8\r\n" +
    "X-MMS-IM-Format: FN=Segoe%20UI; EF=; CO=0; CS=0; PF=22\r\n" +
    "\r\n" +
    text
  );
}

/** MSNP transports display names URL-encoded. */
export function encodeName(name: string): string {
  return encodeURIComponent(name);
}

export function decodeName(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}
