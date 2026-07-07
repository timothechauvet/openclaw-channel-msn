import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MsnClient, type IncomingMsnMessage } from "./msn/client.js";
import { registerEscargotAccount } from "./msn/register.js";
import { validateConfig, type MsnConfig } from "./types.js";

// --- OpenClaw SDK type stubs (mirrors openclaw-channel-deltachat; the real
// SDK is a peerDependency we don't import from) ---

type OpenClawConfig = Record<string, unknown>;

interface ChannelLogSink {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

interface ChannelGatewayContext {
  cfg: OpenClawConfig;
  accountId: string;
  account: ResolvedAccount;
  abortSignal: AbortSignal;
  log?: ChannelLogSink;
  channelRuntime?: {
    reply: {
      dispatchReplyWithBufferedBlockDispatcher: (params: {
        ctx: Record<string, unknown>;
        cfg: OpenClawConfig;
        dispatcherOptions: {
          deliver: (
            payload: { text?: string; mediaUrl?: string },
            info: { kind: string },
          ) => Promise<void>;
          onError?: (err: unknown, info: { kind: string }) => void;
        };
      }) => Promise<unknown>;
      finalizeInboundContext: <T extends Record<string, unknown>>(ctx: T) => T;
    };
  };
}

interface ChannelOutboundContext {
  cfg: OpenClawConfig;
  to: string;
  text: string;
  accountId?: string | null;
}

interface OutboundDeliveryResult {
  messageId?: string;
}

interface ResolvedAccount extends Partial<MsnConfig> {
  id: string;
  label: string;
  enabled: boolean;
}

// --- Helpers (exported for testing) ---

export function buildSessionKey(login: string): string {
  return `msn:dm:${login.toLowerCase()}`;
}

/** Extract the peer login from a session key or accept a raw login. */
export function loginFromSessionKey(key: string): string {
  return (key.startsWith("msn:dm:") ? key.slice("msn:dm:".length) : key).toLowerCase();
}

export function checkAllowFrom(
  allowFrom: string[] | undefined,
  sender: string,
): boolean {
  if (!allowFrom || allowFrom.length === 0) return true;
  return allowFrom.includes(sender.toLowerCase());
}

/** MSN clients truncate/reject large MSG payloads; stay well under the
 *  ~1664-byte switchboard limit. Splits on paragraph/line/sentence/word
 *  boundaries, hard split as last resort. */
const MSN_MESSAGE_MAX_LEN = 1200;

export function splitMessage(text: string, maxLen = MSN_MESSAGE_MAX_LEN): string[] {
  if (text.length <= maxLen) return [text];

  const parts: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitAt = -1;
    for (const boundary of ["\n\n", "\n", ". ", " "]) {
      const idx = remaining.lastIndexOf(boundary, maxLen);
      if (idx > maxLen * 0.5) {
        splitAt = boundary === ". " ? idx + 1 : idx;
        break;
      }
    }
    if (splitAt === -1) splitAt = maxLen;
    parts.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

function resolveAccountFromConfig(
  cfg: OpenClawConfig,
  _accountId?: string | null,
): ResolvedAccount {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  const msn = (channels?.msn ?? {}) as Record<string, unknown>;
  return {
    id: "default",
    label: "MSN Messenger",
    enabled: (msn.enabled as boolean) ?? true,
    email: msn.email as string | undefined,
    password: msn.password as string | undefined,
    displayName: msn.displayName as string | undefined,
    server: msn.server as string | undefined,
    port: msn.port as number | undefined,
    nexusUrl: msn.nexusUrl as string | undefined,
    autoRegister: msn.autoRegister as boolean | undefined,
    registerEmail: msn.registerEmail as string | undefined,
    allowFrom: msn.allowFrom as string[] | undefined,
    autoAcceptContacts: msn.autoAcceptContacts as boolean | undefined,
  };
}

/** Agent display name from the workspace IDENTITY.md, like the deltachat plugin. */
async function resolveAgentName(cfg: OpenClawConfig): Promise<string | undefined> {
  try {
    const agents = cfg.agents as Record<string, unknown> | undefined;
    const defaults = agents?.defaults as Record<string, unknown> | undefined;
    const workspace = defaults?.workspace as string | undefined;
    if (!workspace) return undefined;
    const content = await readFile(resolve(workspace, "IDENTITY.md"), "utf-8");
    return /\*\*Name:\*\*\s*(.+)/.exec(content)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

/** Shared status for the gateway dashboard. */
export const runtimeState: {
  client: MsnClient | null;
  login: string | null;
} = { client: null, login: null };

// --- Channel Plugin Factory ---

export function createMsnChannel() {
  let client: MsnClient | null = null;
  let accountStopped: (() => void) | null = null;

  return {
    id: "msn" as const,

    meta: {
      id: "msn" as const,
      label: "MSN Messenger",
      selectionLabel: "MSN Messenger (Escargot)",
      docsPath: "msn",
      blurb: "Bridge MSN Messenger / Windows Live Messenger (Escargot) to OpenClaw agents",
      aliases: ["wlm", "messenger"],
    },

    capabilities: {
      chatTypes: ["direct"] as Array<"direct" | "group">,
    },

    config: {
      listAccountIds: (_cfg: OpenClawConfig): string[] => ["default"],

      resolveAccount: resolveAccountFromConfig,

      isEnabled: (account: ResolvedAccount): boolean => account.enabled,

      isConfigured: (account: ResolvedAccount): boolean =>
        !!account.email && !!account.password,

      unconfiguredReason: (account: ResolvedAccount): string =>
        account.email && account.password
          ? ""
          : "Set channels.msn.email and channels.msn.password (your Escargot account)",

      describeAccount: (account: ResolvedAccount) => ({
        accountId: account.id,
        name: account.label,
        enabled: account.enabled,
        configured: !!account.email && !!account.password,
      }),
    },

    outbound: {
      deliveryMode: "direct" as const,
      textChunkLimit: 0,

      sendText: async (ctx: ChannelOutboundContext): Promise<OutboundDeliveryResult> => {
        if (!client) throw new Error("MSN client not started");
        const peer = loginFromSessionKey(ctx.to);
        for (const chunk of splitMessage(ctx.text)) {
          await client.sendText(peer, chunk);
        }
        return {};
      },
    },

    gateway: {
      startAccount: async (ctx: ChannelGatewayContext): Promise<void> => {
        if (client) {
          await client.stop();
          client = null;
        }
        if (accountStopped) {
          accountStopped();
          accountStopped = null;
        }

        const log = ctx.log ?? {
          info: (msg: string) => console.log(`[msn] ${msg}`),
          warn: (msg: string) => console.warn(`[msn] ${msg}`),
          error: (msg: string) => console.error(`[msn] ${msg}`),
        };

        const agentName = await resolveAgentName(ctx.cfg);
        let config: MsnConfig;
        try {
          config = validateConfig({
            ...ctx.account,
            displayName: ctx.account.displayName ?? agentName,
          });
        } catch (err) {
          log.error(`Invalid MSN configuration: ${err}`);
          throw err;
        }

        // Best-effort account creation from just email+password.
        if (config.autoRegister) {
          const username = config.email!.split("@")[0]!;
          log.info(`Attempting Escargot account registration for "${username}"`);
          const result = await registerEscargotAccount({
            username,
            password: config.password!,
            email: config.registerEmail,
          });
          if (result.ok) {
            log.info("Escargot account created");
          } else {
            // The account may already exist — always fall through to login.
            log.warn(`Auto-registration did not complete: ${result.error}`);
          }
        }

        client = new MsnClient({
          login: config.email!,
          password: config.password!,
          displayName: config.displayName,
          server: config.server,
          port: config.port,
          nexusUrl: config.nexusUrl,
          autoAcceptContacts: config.autoAcceptContacts,
          logger: log,
        });
        runtimeState.client = client;
        runtimeState.login = config.email!;

        client.on("message", async (msg: IncomingMsnMessage) => {
          const sender = msg.from.toLowerCase();
          if (!checkAllowFrom(config.allowFrom, sender)) {
            log.warn(`Rejecting message from unauthorized sender: ${sender}`);
            await client
              ?.sendText(
                sender,
                "Sorry, I'm not configured to chat with you. Ask the owner to add you to the allowlist.",
              )
              .catch(() => {});
            return;
          }

          log.info(`Incoming message from ${sender}: "${msg.text.slice(0, 50)}"`);

          if (!ctx.channelRuntime) {
            log.warn(`No channelRuntime — dropping message from ${sender}`);
            return;
          }

          const msgContext: Record<string, unknown> = {
            Body: msg.text,
            From: sender,
            SessionKey: buildSessionKey(sender),
            AccountId: ctx.accountId,
            ChatType: "direct",
            Provider: "msn",
            SenderId: sender,
            SenderName: msg.name || sender,
            Timestamp: Date.now(),
          };
          if (config.allowFrom) msgContext.OwnerAllowFrom = config.allowFrom;

          await ctx.channelRuntime.reply.dispatchReplyWithBufferedBlockDispatcher({
            ctx: ctx.channelRuntime.reply.finalizeInboundContext(msgContext),
            cfg: ctx.cfg,
            dispatcherOptions: {
              deliver: async (payload) => {
                try {
                  if (payload.text) {
                    for (const chunk of splitMessage(payload.text)) {
                      await client?.sendText(sender, chunk);
                    }
                  }
                } catch (err) {
                  log.error(`Failed to deliver reply to ${sender}: ${err}`);
                }
              },
              onError: (err) => log.error(`Reply dispatch error: ${err}`),
            },
          });
        });

        try {
          await client.start();
        } catch (err) {
          log.error(`Failed to start MSN client: ${err}`);
          runtimeState.client = null;
          runtimeState.login = null;
          client = null;
          throw err;
        }

        log.info(
          `MSN bot online as ${config.email} ("${config.displayName}"). ` +
            `Add this contact from any MSN Messenger / WLM client on Escargot to chat.`,
        );

        // Keep startAccount alive until stopAccount, as the gateway expects.
        await new Promise<void>((resolveStopped) => {
          accountStopped = resolveStopped;
        });
      },

      stopAccount: async (_ctx: ChannelGatewayContext): Promise<void> => {
        if (client) {
          await client.stop();
          client = null;
        }
        runtimeState.client = null;
        runtimeState.login = null;
        if (accountStopped) {
          accountStopped();
          accountStopped = null;
        }
      },
    },

    status: {
      buildAccountSnapshot: () => ({
        accountId: "default",
        name: "MSN Messenger",
        configured: !!runtimeState.login,
        running: !!runtimeState.client,
        connected: !!runtimeState.client?.isConnected,
        login: runtimeState.login ?? undefined,
      }),
    },

    threading: {
      resolveReplyToMode: (): "off" => "off",
    },
  };
}
