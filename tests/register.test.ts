import { describe, it, expect } from "vitest";
import {
  extractCrassToken,
  extractFormFailure,
  registerEscargotAccount,
} from "../src/msn/register.js";

const STEP1_HTML = `
<form method="post" action="/register/">
  <input class="form-check-input" type="radio" name="type" value="ppn"/>
  <input name="__crass_nx" type="hidden" value="TOKEN_ONE" /></form>`;

const STEP2_HTML = `
<h4 class="card-subtitle">Step 2</h4>
<form id="register-form" action="/register/" method="post">
  <input type="text" name="username"/>
  <input type="password" name="password"/>
  <div id="register-captcha" data-sitekey="0xAAAA"></div>
  <input name="__crass_nx" type="hidden" value="TOKEN_TWO" /></form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>`;

describe("extractCrassToken", () => {
  it("finds the CSRF token", () => {
    expect(extractCrassToken(STEP1_HTML)).toBe("TOKEN_ONE");
  });

  it("returns null when absent", () => {
    expect(extractCrassToken("<html></html>")).toBeNull();
  });
});

describe("extractFormFailure", () => {
  it("detects the Turnstile captcha", () => {
    expect(extractFormFailure(STEP2_HTML).captcha).toBe(true);
  });

  it("extracts visible error messages", () => {
    const html = '<div class="alert alert-danger">Username is already taken</div>';
    expect(extractFormFailure(html).error).toBe("Username is already taken");
  });
});

describe("registerEscargotAccount", () => {
  function fakeFetch(pages: string[]): typeof fetch {
    let call = 0;
    return (async () => {
      const body = pages[Math.min(call++, pages.length - 1)]!;
      return new Response(body, { status: 200 });
    }) as typeof fetch;
  }

  it("reports captchaRequired when step 2 bounces back to the captcha form", async () => {
    const result = await registerEscargotAccount({
      username: "mybot",
      password: "pw",
      fetchFn: fakeFetch([STEP1_HTML, STEP2_HTML, STEP2_HTML]),
    });
    expect(result.ok).toBe(false);
    expect(result.captchaRequired).toBe(true);
    expect(result.error).toContain("captcha");
  });

  it("fails cleanly when the CSRF token is missing", async () => {
    const result = await registerEscargotAccount({
      username: "mybot",
      password: "pw",
      fetchFn: fakeFetch(["<html>down for maintenance</html>"]),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("CSRF");
  });

  it("fails cleanly on network errors", async () => {
    const result = await registerEscargotAccount({
      username: "mybot",
      password: "pw",
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });
});
