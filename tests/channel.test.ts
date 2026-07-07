import { describe, it, expect } from "vitest";
import {
  buildSessionKey,
  loginFromSessionKey,
  checkAllowFrom,
  splitMessage,
  createMsnChannel,
} from "../src/channel.js";

describe("session keys", () => {
  it("builds msn:dm: keys", () => {
    expect(buildSessionKey("Alice@Hotmail.com")).toBe("msn:dm:alice@hotmail.com");
  });

  it("extracts the login from a session key", () => {
    expect(loginFromSessionKey("msn:dm:alice@hotmail.com")).toBe("alice@hotmail.com");
  });

  it("accepts a raw login too", () => {
    expect(loginFromSessionKey("Alice@Hotmail.com")).toBe("alice@hotmail.com");
  });
});

describe("checkAllowFrom", () => {
  it("allows everyone when unset or empty", () => {
    expect(checkAllowFrom(undefined, "a@b.c")).toBe(true);
    expect(checkAllowFrom([], "a@b.c")).toBe(true);
  });

  it("filters by the allowlist, case-insensitively", () => {
    expect(checkAllowFrom(["friend@hotmail.com"], "Friend@Hotmail.com")).toBe(true);
    expect(checkAllowFrom(["friend@hotmail.com"], "stranger@hotmail.com")).toBe(false);
  });
});

describe("splitMessage", () => {
  it("returns short messages unchanged", () => {
    expect(splitMessage("hello")).toEqual(["hello"]);
  });

  it("splits long messages under the limit", () => {
    const text = "word ".repeat(600).trim(); // ~3000 chars
    const parts = splitMessage(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(1200);
    expect(parts.join(" ")).toBe(text);
  });

  it("prefers paragraph boundaries", () => {
    const para1 = "a".repeat(700);
    const para2 = "b".repeat(700);
    const parts = splitMessage(`${para1}\n\n${para2}`);
    expect(parts).toEqual([para1, para2]);
  });

  it("hard-splits unbreakable text", () => {
    const parts = splitMessage("x".repeat(2500), 1000);
    expect(parts.map((p) => p.length)).toEqual([1000, 1000, 500]);
  });
});

describe("createMsnChannel", () => {
  const channel = createMsnChannel();

  it("has the expected identity", () => {
    expect(channel.id).toBe("msn");
    expect(channel.meta.label).toBe("MSN Messenger");
    expect(channel.capabilities.chatTypes).toEqual(["direct"]);
  });

  it("resolves accounts from cfg.channels.msn", () => {
    const account = channel.config.resolveAccount({
      channels: { msn: { email: "bot@escargot.chat", password: "pw", enabled: true } },
    });
    expect(account.email).toBe("bot@escargot.chat");
    expect(channel.config.isConfigured(account)).toBe(true);
    expect(channel.config.isEnabled(account)).toBe(true);
  });

  it("reports unconfigured accounts", () => {
    const account = channel.config.resolveAccount({});
    expect(channel.config.isConfigured(account)).toBe(false);
    expect(channel.config.unconfiguredReason(account)).toContain("channels.msn.email");
  });

  it("fails outbound sends when the client is not started", async () => {
    await expect(
      channel.outbound.sendText({ cfg: {}, to: "msn:dm:a@b.c", text: "hi" }),
    ).rejects.toThrow(/not started/);
  });
});
