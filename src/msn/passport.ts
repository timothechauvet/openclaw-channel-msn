/**
 * MSN Passport 1.4 "Tweener" (TWN) token authentication against Escargot.
 *
 * After `USR <trid> TWN I <login>` the notification server replies
 * `USR <trid> TWN S <challenge>`. The client then performs an HTTPS GET on
 * the nexus login URL with a `Passport1.4` Authorization header carrying the
 * credentials and the challenge parameters, and receives a token in the
 * `Authentication-Info` header (`from-PP='<token>'`), which it sends back as
 * `USR <trid> TWN S <token>`.
 *
 * Reference: legacy msnclient (proven against escargot.chat) and
 * docs/escargot/AUTH.md.
 */

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: "manual" | "follow" },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/** Default Passport challenge params, used when the server sends none. */
const DEFAULT_CHALLENGE = "ct=1,rver=1,wp=FS_40SEC_0_COMPACT,lc=1,id=1";

export function buildPassportHeader(
  login: string,
  password: string,
  challenge?: string,
): string {
  const params = challenge && challenge.length > 0 ? challenge : DEFAULT_CHALLENGE;
  return (
    "Passport1.4 OrgVerb=GET,OrgURL=http%3A%2F%2Fmessenger%2Emsn%2Ecom," +
    `sign-in=${encodeURIComponent(login)},pwd=${encodeURIComponent(password)},` +
    params
  );
}

/**
 * Parse an Authentication-Info / WWW-Authenticate Passport1.4 header value.
 * Returns the token on success, null when the server reports failure.
 */
export function parseAuthenticationInfo(header: string): string | null {
  if (/da-status=failed/.test(header)) return null;
  const m = /from-PP='([^']+)'/.exec(header);
  return m ? m[1]! : null;
}

export class PassportAuthError extends Error {}

/** Fetch a TWN token. Throws PassportAuthError on bad credentials. */
export async function fetchPassportToken(opts: {
  nexusUrl: string;
  login: string;
  password: string;
  challenge?: string;
  fetchFn?: FetchLike;
}): Promise<string> {
  const doFetch: FetchLike = opts.fetchFn ?? (fetch as unknown as FetchLike);
  const res = await doFetch(opts.nexusUrl, {
    headers: {
      Authorization: buildPassportHeader(opts.login, opts.password, opts.challenge),
    },
  });

  const info =
    res.headers.get("authentication-info") ?? res.headers.get("www-authenticate");
  if (res.status === 401 || !info) {
    throw new PassportAuthError(
      `Passport login rejected (HTTP ${res.status}). Check email/password.`,
    );
  }
  const token = parseAuthenticationInfo(info);
  if (!token) {
    throw new PassportAuthError("Passport login failed: incorrect email or password.");
  }
  return token;
}
