/**
 * Best-effort Escargot account creation from just a username + password.
 *
 * Escargot's signup lives at https://account.escargot.chat/register/ and is a
 * two-step form protected by a per-session CSRF token (`__crass_nx`) and, on
 * the final step, a Cloudflare Turnstile captcha. We automate everything
 * except the captcha:
 *
 *  - step 1: account type (ppn = Passport/MSN) + date of birth
 *  - step 2: username/email/password (+ optional `captchaToken` if the caller
 *    solved Turnstile out of band, submitted as `cf-turnstile-response`)
 *
 * Without a captcha token the server rejects step 2; we detect that and
 * return `captchaRequired: true` so the caller can point the user at the
 * signup page instead of failing opaquely.
 */

export interface RegisterOptions {
  /** Bare username (no @domain) — the MSN login becomes <username>@escargot.chat */
  username: string;
  password: string;
  /** Contact email for activation/recovery. Defaults to <username>@escargot.chat */
  email?: string;
  registerUrl?: string;
  captchaToken?: string;
  fetchFn?: typeof fetch;
}

export interface RegisterResult {
  ok: boolean;
  captchaRequired?: boolean;
  error?: string;
}

export const DEFAULT_REGISTER_URL = "https://account.escargot.chat/register/";

/** Extract the __crass_nx CSRF token from a registration page. */
export function extractCrassToken(html: string): string | null {
  const m = /name="__crass_nx"[^>]*value="([^"]+)"/.exec(html);
  return m ? m[1]! : null;
}

/** Heuristic: does the page still ask for the Turnstile captcha / show errors? */
export function extractFormFailure(html: string): { captcha: boolean; error?: string } {
  const captcha = /turnstile|register-captcha/i.test(html);
  const err = /class="[^"]*(?:invalid-feedback|alert-danger)[^"]*"[^>]*>\s*([^<]+)/i.exec(
    html,
  );
  return { captcha, error: err?.[1]?.trim() };
}

function collectCookies(jar: Map<string, string>, res: Response): void {
  const setCookies =
    (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ??
    (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  for (const c of setCookies) {
    const [pair] = c.split(";");
    const eq = pair!.indexOf("=");
    if (eq > 0) jar.set(pair!.slice(0, eq), pair!.slice(eq + 1));
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function registerEscargotAccount(
  opts: RegisterOptions,
): Promise<RegisterResult> {
  const doFetch = opts.fetchFn ?? fetch;
  const url = opts.registerUrl ?? DEFAULT_REGISTER_URL;
  const login = `${opts.username}@escargot.chat`;
  const email = opts.email ?? login;
  const jar = new Map<string, string>();

  try {
    // Step 0: fetch the form to obtain session cookie + CSRF token
    const page = await doFetch(url);
    collectCookies(jar, page);
    let token = extractCrassToken(await page.text());
    if (!token) return { ok: false, error: "Could not find CSRF token on signup page" };

    // Step 1: account type + date of birth
    const step1 = new URLSearchParams({
      type: "ppn",
      dob_month: "6",
      dob_day: "15",
      dob_year: "1990",
      code: "",
      recruiter: "",
      offer: "",
      __crass_nx: token,
    });
    const res1 = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader(jar),
      },
      body: step1.toString(),
    });
    collectCookies(jar, res1);
    const html1 = await res1.text();
    token = extractCrassToken(html1);
    if (!token) return { ok: false, error: "Signup step 1 rejected" };

    // Step 2: credentials
    const step2 = new URLSearchParams({
      type: "ppn",
      dob_month: "6",
      dob_day: "15",
      dob_year: "1990",
      offer: "",
      recruiter: "",
      username: opts.username,
      email,
      email_confirm: email,
      password: opts.password,
      password_confirm: opts.password,
      display_group: "457",
      code: "",
      terms: "1",
      __crass_nx: token,
    });
    if (opts.captchaToken) step2.set("cf-turnstile-response", opts.captchaToken);

    const res2 = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader(jar),
      },
      body: step2.toString(),
    });
    const html2 = await res2.text();

    if (/registered|activation|success|welcome/i.test(html2) && !/error/i.test(html2)) {
      return { ok: true };
    }
    const failure = extractFormFailure(html2);
    if (failure.captcha && !opts.captchaToken) {
      return {
        ok: false,
        captchaRequired: true,
        error:
          "Escargot signup requires solving a Cloudflare Turnstile captcha. " +
          `Register manually at ${url} with username "${opts.username}", then restart.`,
      };
    }
    return { ok: false, error: failure.error ?? "Signup rejected by server" };
  } catch (err) {
    return { ok: false, error: `Signup request failed: ${err}` };
  }
}
