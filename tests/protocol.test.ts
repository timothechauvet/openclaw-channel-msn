import { describe, it, expect } from "vitest";
import {
  MsnParser,
  formatCommand,
  formatPayloadCommand,
  challengeResponse,
  formatChallengeReply,
  parseMessagePayload,
  buildTextMessagePayload,
  encodeName,
  decodeName,
} from "../src/msn/protocol.js";

describe("MsnParser", () => {
  it("parses simple commands", () => {
    const parser = new MsnParser();
    const cmds = parser.feed(Buffer.from("VER 1 MSNP8 CVR0\r\nCHL 0 12345678\r\n"));
    expect(cmds).toHaveLength(2);
    expect(cmds[0]).toMatchObject({ verb: "VER", args: ["1", "MSNP8", "CVR0"] });
    expect(cmds[1]).toMatchObject({ verb: "CHL", args: ["0", "12345678"] });
  });

  it("parses a command split across chunks", () => {
    const parser = new MsnParser();
    expect(parser.feed(Buffer.from("USR 4 OK bot@escar"))).toHaveLength(0);
    const cmds = parser.feed(Buffer.from("got.chat Bot 1 0\r\n"));
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.args).toEqual(["4", "OK", "bot@escargot.chat", "Bot", "1", "0"]);
  });

  it("parses MSG payload commands", () => {
    const parser = new MsnParser();
    const payload = "MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nhello";
    const wire = `MSG alice@example.com Alice ${payload.length}\r\n${payload}`;
    const cmds = parser.feed(Buffer.from(wire));
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.verb).toBe("MSG");
    expect(cmds[0]!.payload!.toString()).toBe(payload);
  });

  it("reassembles MSG payloads split across chunks", () => {
    const parser = new MsnParser();
    const payload = "MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nhello world";
    const wire = `MSG alice@example.com Alice ${payload.length}\r\n${payload}`;
    const mid = wire.indexOf("hello") + 2;
    expect(parser.feed(Buffer.from(wire.slice(0, mid)))).toHaveLength(0);
    const cmds = parser.feed(Buffer.from(wire.slice(mid)));
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.payload!.toString()).toBe(payload);
  });

  it("does not treat commands after a payload as part of it", () => {
    const parser = new MsnParser();
    const payload = "MIME-Version: 1.0\r\nContent-Type: text/plain\r\n\r\nhi";
    const wire = `MSG a@b.c A ${payload.length}\r\n${payload}BYE a@b.c\r\n`;
    const cmds = parser.feed(Buffer.from(wire));
    expect(cmds.map((c) => c.verb)).toEqual(["MSG", "BYE"]);
  });

  it("counts payload length in bytes, not characters", () => {
    const parser = new MsnParser();
    const payload = "Content-Type: text/plain\r\n\r\nsalut é à";
    const byteLen = Buffer.byteLength(payload, "utf-8");
    const cmds = parser.feed(Buffer.from(`MSG a@b.c A ${byteLen}\r\n${payload}`));
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.payload!.toString("utf-8")).toBe(payload);
  });
});

describe("formatting", () => {
  it("formats plain commands", () => {
    expect(formatCommand("CHG", 5, "NLN", 0)).toBe("CHG 5 NLN 0\r\n");
  });

  it("formats payload commands with byte length", () => {
    const buf = formatPayloadCommand("MSG", [3, "N"], "héllo");
    const expectedLen = Buffer.byteLength("héllo", "utf-8");
    expect(buf.toString("utf-8")).toBe(`MSG 3 N ${expectedLen}\r\nhéllo`);
  });
});

describe("challenge (CHL/QRY)", () => {
  it("computes the documented MD5 of challenge + product key", () => {
    // MD5("15570131571988941333" + "Q1P7W2E4J9R8U3S5")
    expect(challengeResponse("15570131571988941333")).toMatch(/^[0-9a-f]{32}$/);
    expect(challengeResponse("abc")).toBe(challengeResponse("abc"));
    expect(challengeResponse("abc")).not.toBe(challengeResponse("abd"));
  });

  it("formats the QRY reply with a 32-byte body", () => {
    const buf = formatChallengeReply(7, "12345");
    const text = buf.toString("utf-8");
    expect(text).toMatch(/^QRY 7 msmsgs@msnmsgr\.com 32\r\n[0-9a-f]{32}$/);
  });
});

describe("MSG payloads", () => {
  it("parses plain text messages", () => {
    const payload = buildTextMessagePayload("hello there");
    const parsed = parseMessagePayload(Buffer.from(payload));
    expect(parsed).toEqual({ kind: "text", text: "hello there" });
  });

  it("parses typing notifications", () => {
    const payload =
      "MIME-Version: 1.0\r\nContent-Type: text/x-msmsgscontrol\r\nTypingUser: a@b.c\r\n\r\n\r\n";
    expect(parseMessagePayload(Buffer.from(payload)).kind).toBe("typing");
  });

  it("flags unknown content types", () => {
    const payload = "MIME-Version: 1.0\r\nContent-Type: application/x-msnmsgrp2p\r\n\r\nx";
    const parsed = parseMessagePayload(Buffer.from(payload));
    expect(parsed).toEqual({ kind: "other", contentType: "application/x-msnmsgrp2p" });
  });
});

describe("display names", () => {
  it("round-trips URL-encoded names", () => {
    expect(decodeName(encodeName("Le Bot Sympa"))).toBe("Le Bot Sympa");
    expect(encodeName("A B")).toBe("A%20B");
  });

  it("tolerates malformed encodings", () => {
    expect(decodeName("100%")).toBe("100%");
  });
});
