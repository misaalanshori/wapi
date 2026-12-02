import { Type } from "@sinclair/typebox";
import type { HookEngine } from "./hook-engine.js";

/**
 * Registers the session-scoped `hook` tool for creating, listing, and cancelling
 * self-triggering loopback webhook endpoints usable from background scripts in any language.
 */
export function registerHookTool(sessionId: string, engine: HookEngine) {
  return (pi: any) => {
    pi.registerTool({
      name: "hook",
      label: "Programmatic Hook",
      description:
        "Create, list, or cancel self-triggering loopback HTTP hooks so background scripts " +
        "(Python, Node, Bash, tmux, etc.) can wake you up when done or when an event occurs instead of sleeping/blocking a turn. " +
        "A triggered hook routes straight back to this active WhatsApp chat.",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("create"),
          Type.Literal("list"),
          Type.Literal("cancel"),
        ]),
        prompt: Type.Optional(
          Type.String({
            description:
              "Required for 'create': instructions for what you should do when this hook triggers (or times out).",
          })
        ),
        label: Type.Optional(
          Type.String({ description: "Short human-readable name for this hook (e.g. 'train-job')" })
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("once"), Type.Literal("persistent")], {
            description:
              "Hook lifecycle mode: 'once' (default, auto-consumes after first trigger) or 'persistent' (reusable watcher).",
          })
        ),
        ttlSeconds: Type.Optional(
          Type.Number({
            description: "Time-to-live in seconds before the hook expires (default: 86400 / 24h).",
          })
        ),
        cooldownSeconds: Type.Optional(
          Type.Number({
            description:
              "Minimum seconds between fires for 'persistent' hooks (enforces server minimum cooldown).",
          })
        ),
        maxFires: Type.Optional(
          Type.Number({
            description: "Maximum trigger count for 'persistent' hooks before auto-consuming.",
          })
        ),
        notifyOnTimeout: Type.Optional(
          Type.Boolean({
            description:
              "If true, wake the assistant if ttlSeconds expires with 0 triggers (useful dead-man alert if a background job crashes silently).",
          })
        ),
        id: Type.Optional(
          Type.String({ description: "Required for 'cancel': hook ID (hk_...) to cancel." })
        ),
      }),
      execute: async (_toolCallId: string, params: any) => {
        try {
          switch (params.action) {
            case "create": {
              if (!params.prompt) {
                return {
                  isError: true,
                  content: [{ type: "text", text: "Missing 'prompt' parameter for create" }],
                };
              }

              const { record, url } = await engine.createHook(sessionId, {
                prompt: params.prompt,
                label: params.label,
                mode: params.mode,
                ttlSeconds: params.ttlSeconds,
                cooldownSeconds: params.cooldownSeconds,
                maxFires: params.maxFires,
                notifyOnTimeout: params.notifyOnTimeout,
              });

              const lines = [
                "Hook created successfully.",
                `ID: ${record.id}`,
                `URL: ${url}`,
                `Mode: ${record.mode}${record.mode === "persistent" ? ` (cooldown: ${record.cooldownSeconds}s${record.maxFires ? `, maxFires: ${record.maxFires}` : ""})` : ""}`,
                `Expires at: ${record.expiresAt} (notifyOnTimeout: ${record.notifyOnTimeout === 1})`,
                ...(record.label ? [`Label: ${record.label}`] : []),
                "",
                "How to trigger from any language or background process:",
                `• Crash-safe detached runner: wapi-hook run ${url} -- python3 your_script.py`,
                `• Direct shell trigger:       curl -fsS -X POST -H "Content-Type: application/json" -d '{"status":"ok"}' ${url}`,
                `• Or POST from Python/Node using standard HTTP client to: ${url}`,
              ];

              return {
                content: [{ type: "text", text: lines.join("\n") }],
              };
            }

            case "list": {
              const hooks = await engine.listHooks(sessionId);
              if (hooks.length === 0) {
                return {
                  content: [{ type: "text", text: "No active hooks for this session." }],
                };
              }

              const lines = hooks.map((h) => {
                const firesStr =
                  h.maxFires !== null && h.maxFires !== undefined
                    ? `${h.fireCount}/${h.maxFires}`
                    : `${h.fireCount}/unlimited`;
                return (
                  `- [${h.id}] (${h.mode}, Fires: ${firesStr}, Expires: ${h.expiresAt}` +
                  `${h.notifyOnTimeout === 1 ? ", notifyOnTimeout" : ""})` +
                  `${h.label ? ` | Label: ${h.label}` : ""}\n  Prompt: "${h.prompt}"`
                );
              });

              return {
                content: [
                  {
                    type: "text",
                    text: `Active hooks for this session:\n\n${lines.join("\n")}`,
                  },
                ],
              };
            }

            case "cancel": {
              if (!params.id) {
                return {
                  isError: true,
                  content: [{ type: "text", text: "Missing required 'id' parameter for cancel" }],
                };
              }
              const cancelled = await engine.cancelHook(sessionId, params.id);
              if (!cancelled) {
                return {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: `Hook ${params.id} was not found or is already inactive.`,
                    },
                  ],
                };
              }
              return {
                content: [{ type: "text", text: `Hook ${params.id} cancelled.` }],
              };
            }

            default:
              return {
                isError: true,
                content: [{ type: "text", text: `Unknown action: ${params.action}` }],
              };
          }
        } catch (err: any) {
          return {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          };
        }
      },
    });
  };
}
