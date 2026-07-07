import { describe, it, expect } from "vitest";
import { validateConfig, DEFAULT_CONFIG } from "../src/types.js";

describe("validateConfig", () => {
  it("applies defaults", () => {
    const cfg = validateConfig({ email: "bot@escargot.chat", password: "pw" });
    expect(cfg.server).toBe(DEFAULT_CONFIG.server);
    expect(cfg.port).toBe(1863);
    expect(cfg.nexusUrl).toBe(DEFAULT_CONFIG.nexusUrl);
    expect(cfg.autoRegister).toBe(false);
    expect(cfg.autoAcceptContacts).toBe(true);
  });

  it("normalizes bare usernames to @escargot.chat", () => {
    const cfg = validateConfig({ email: "MyBot", password: "pw" });
    expect(cfg.email).toBe("mybot@escargot.chat");
  });

  it("lowercases the login", () => {
    const cfg = validateConfig({ email: "Bot@Escargot.Chat", password: "pw" });
    expect(cfg.email).toBe("bot@escargot.chat");
  });

  it("requires email", () => {
    expect(() => validateConfig({ password: "pw" })).toThrow(/email is required/);
  });

  it("requires password", () => {
    expect(() => validateConfig({ email: "bot@escargot.chat" })).toThrow(
      /password is required/,
    );
  });

  it("rejects invalid ports", () => {
    expect(() =>
      validateConfig({ email: "a@b.c", password: "pw", port: 0 }),
    ).toThrow(/port/);
    expect(() =>
      validateConfig({ email: "a@b.c", password: "pw", port: 70000 }),
    ).toThrow(/port/);
  });

  it("rejects invalid nexus URLs", () => {
    expect(() =>
      validateConfig({ email: "a@b.c", password: "pw", nexusUrl: "not a url" }),
    ).toThrow(/nexusUrl/);
    expect(() =>
      validateConfig({ email: "a@b.c", password: "pw", nexusUrl: "ftp://x.y/z" }),
    ).toThrow(/http/);
  });

  it("validates and lowercases allowFrom", () => {
    const cfg = validateConfig({
      email: "a@b.c",
      password: "pw",
      allowFrom: ["Friend@Hotmail.com"],
    });
    expect(cfg.allowFrom).toEqual(["friend@hotmail.com"]);
    expect(() =>
      validateConfig({ email: "a@b.c", password: "pw", allowFrom: ["not-an-email"] }),
    ).toThrow(/allowFrom/);
  });
});
