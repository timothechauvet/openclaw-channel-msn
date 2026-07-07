/**
 * MSN channel plugin configuration (cfg.channels.msn in OpenClaw config).
 */
export interface MsnConfig {
  enabled: boolean;
  /** Escargot account login, e.g. mybot@escargot.chat */
  email?: string;
  password?: string;
  /** Friendly name shown to MSN contacts. */
  displayName: string;
  /** Notification/dispatch server host. */
  server: string;
  port: number;
  /** Passport 1.4 (TWN) login URL. */
  nexusUrl: string;
  /** Best-effort account creation on first start (captcha may block it). */
  autoRegister: boolean;
  /** Contact email used when auto-registering. */
  registerEmail?: string;
  /** Allowed sender logins; empty/absent = everyone. */
  allowFrom?: string[];
  /** Auto-allow people who add the bot. */
  autoAcceptContacts: boolean;
}

export const DEFAULT_CONFIG = {
  enabled: true,
  displayName: "OC",
  server: "msnmsgr.escargot.chat",
  port: 1863,
  nexusUrl: "https://msnmsgr.escargot.chat/login",
  autoRegister: false,
  autoAcceptContacts: true,
} satisfies Partial<MsnConfig>;

function isValidLogin(login: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login);
}

/**
 * Validate and normalize the channel config. Throws on invalid input.
 */
export function validateConfig(config: Partial<MsnConfig>): MsnConfig {
  const merged: MsnConfig = {
    ...DEFAULT_CONFIG,
    ...config,
    enabled: config.enabled ?? DEFAULT_CONFIG.enabled,
    displayName: config.displayName ?? DEFAULT_CONFIG.displayName,
    server: config.server ?? DEFAULT_CONFIG.server,
    port: config.port ?? DEFAULT_CONFIG.port,
    nexusUrl: config.nexusUrl ?? DEFAULT_CONFIG.nexusUrl,
    autoRegister: config.autoRegister ?? DEFAULT_CONFIG.autoRegister,
    autoAcceptContacts: config.autoAcceptContacts ?? DEFAULT_CONFIG.autoAcceptContacts,
  };

  if (!merged.email) {
    throw new Error("email is required (your Escargot login, e.g. mybot@escargot.chat)");
  }
  // Bare usernames are accepted and normalized to @escargot.chat.
  if (!merged.email.includes("@")) {
    merged.email = `${merged.email}@escargot.chat`;
  }
  if (!isValidLogin(merged.email)) {
    throw new Error(`email is not a valid MSN login: ${merged.email}`);
  }
  merged.email = merged.email.toLowerCase();

  if (!merged.password) {
    throw new Error("password is required");
  }

  if (merged.port <= 0 || merged.port > 65535 || !Number.isInteger(merged.port)) {
    throw new Error(`port must be a valid TCP port, got: ${merged.port}`);
  }

  let nexus: URL;
  try {
    nexus = new URL(merged.nexusUrl);
  } catch {
    throw new Error(`nexusUrl is invalid: ${merged.nexusUrl}`);
  }
  if (nexus.protocol !== "https:" && nexus.protocol !== "http:") {
    throw new Error(`nexusUrl must be http(s), got: ${nexus.protocol}`);
  }

  if (merged.allowFrom) {
    if (!Array.isArray(merged.allowFrom)) {
      throw new Error("allowFrom must be an array of MSN logins");
    }
    for (const entry of merged.allowFrom) {
      if (typeof entry !== "string" || !isValidLogin(entry)) {
        throw new Error(`Invalid login in allowFrom: ${entry}`);
      }
    }
    merged.allowFrom = merged.allowFrom.map((e) => e.toLowerCase());
  }

  return merged;
}
