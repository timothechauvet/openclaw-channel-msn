import { createMsnChannel, runtimeState } from "./channel.js";
import { registerEscargotAccount } from "./msn/register.js";

/** OpenClaw API surface used by this plugin. */
interface OpenClawAPI {
  registerChannel: (channel: unknown) => void;
  registerCli?: (
    registrar: (ctx: {
      program: {
        command: (name: string) => {
          description: (desc: string) => {
            action: (fn: (...args: unknown[]) => void | Promise<void>) => void;
          };
        };
      };
      logger: { info: (msg: string) => void; error: (msg: string) => void };
    }) => void,
    opts?: { commands?: string[] },
  ) => void;
}

/**
 * Register the MSN Messenger (Escargot) channel plugin with OpenClaw.
 */
export default function register(api: OpenClawAPI): void {
  api.registerChannel(createMsnChannel());

  api.registerCli?.(
    (ctx) => {
      ctx.program
        .command("msn-status")
        .description("Show the MSN (Escargot) bot connection status")
        .action(() => {
          if (!runtimeState.login) {
            ctx.logger.info("MSN channel not started.");
            return;
          }
          ctx.logger.info(
            `Login: ${runtimeState.login} — ${
              runtimeState.client?.isConnected ? "connected" : "disconnected"
            }`,
          );
        });

    },
    { commands: ["msn-status"] },
  );
}

export { createMsnChannel, registerEscargotAccount };
