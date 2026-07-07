import { describe, it, expect } from "vitest";
import {
  buildPassportHeader,
  parseAuthenticationInfo,
  fetchPassportToken,
  PassportAuthError,
} from "../src/msn/passport.js";

function fakeResponse(status: number, headers: Record<string, string>) {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    status,
    headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
  };
}

describe("buildPassportHeader", () => {
  it("includes credentials and default challenge params", () => {
    const h = buildPassportHeader("bot@escargot.chat", "s3cret");
    expect(h).toContain("Passport1.4");
    expect(h).toContain("sign-in=bot%40escargot.chat");
    expect(h).toContain("pwd=s3cret");
    expect(h).toContain("ct=1,rver=1");
  });

  it("uses the server challenge when provided", () => {
    const h = buildPassportHeader("a@b.c", "p", "lc=1033,id=507,tw=40,ct=1234");
    expect(h).toContain("lc=1033,id=507,tw=40,ct=1234");
    expect(h).not.toContain("wp=FS_40SEC_0_COMPACT");
  });

  it("escapes special characters in the password", () => {
    const h = buildPassportHeader("a@b.c", "p,w=d");
    expect(h).toContain("pwd=p%2Cw%3Dd");
  });
});

describe("parseAuthenticationInfo", () => {
  it("extracts the token from from-PP", () => {
    const header = "Passport1.4 da-status=success,tname=MSPAuth,from-PP='t0ken123abc'";
    expect(parseAuthenticationInfo(header)).toBe("t0ken123abc");
  });

  it("returns null on failure status", () => {
    expect(parseAuthenticationInfo("Passport1.4 da-status=failed")).toBeNull();
  });
});

describe("fetchPassportToken", () => {
  it("returns the token on success", async () => {
    const token = await fetchPassportToken({
      nexusUrl: "https://example.com/login",
      login: "a@b.c",
      password: "p",
      fetchFn: async (_url, init) => {
        expect(init?.headers?.Authorization).toContain("Passport1.4");
        return fakeResponse(200, {
          "Authentication-Info": "Passport1.4 da-status=success,from-PP='abc123'",
        });
      },
    });
    expect(token).toBe("abc123");
  });

  it("throws PassportAuthError on bad credentials", async () => {
    await expect(
      fetchPassportToken({
        nexusUrl: "https://example.com/login",
        login: "a@b.c",
        password: "wrong",
        fetchFn: async () =>
          fakeResponse(200, { "Authentication-Info": "Passport1.4 da-status=failed" }),
      }),
    ).rejects.toBeInstanceOf(PassportAuthError);
  });

  it("throws on 401 with no header", async () => {
    await expect(
      fetchPassportToken({
        nexusUrl: "https://example.com/login",
        login: "a@b.c",
        password: "wrong",
        fetchFn: async () => fakeResponse(401, {}),
      }),
    ).rejects.toBeInstanceOf(PassportAuthError);
  });
});
