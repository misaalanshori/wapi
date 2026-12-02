import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerHookTool } from "../src/hook-tool.js";

describe("registerHookTool", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockEngine: any;

  beforeEach(() => {
    registeredTool = undefined;
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
    mockEngine = {
      createHook: vi.fn().mockResolvedValue({
        record: {
          id: "hk_0123456789abcdef0123456789abcdef",
          label: "train-model",
          mode: "once",
          prompt: "Summarize metrics",
          createdAt: "2026-12-02T12:00:00.000Z",
          expiresAt: "2026-12-03T12:00:00.000Z",
          cooldownSeconds: 0,
          maxFires: 1,
          fireCount: 0,
          notifyOnTimeout: 1,
          status: "active",
        },
        url: "http://127.0.0.1:18790/hooks/hk_0123456789abcdef0123456789abcdef",
      }),
      listHooks: vi.fn().mockResolvedValue([]),
      cancelHook: vi.fn().mockResolvedValue(true),
    };
  });

  it("registers hook tool closed over sessionId without exposing sessionId or chatJid params", () => {
    const factory = registerHookTool("sess-abc", mockEngine);
    factory(mockPi);

    expect(mockPi.registerTool).toHaveBeenCalledTimes(1);
    expect(registeredTool.name).toBe("hook");
    expect(registeredTool.parameters.properties.action).toBeDefined();
    expect(registeredTool.parameters.properties.sessionId).toBeUndefined();
    expect(registeredTool.parameters.properties.chatJid).toBeUndefined();
  });

  it("creates a hook and returns URL, token, and language-agnostic trigger examples", async () => {
    const factory = registerHookTool("sess-abc", mockEngine);
    factory(mockPi);

    const res = await registeredTool.execute("call-1", {
      action: "create",
      label: "train-model",
      mode: "once",
      prompt: "Summarize metrics",
      notifyOnTimeout: true,
    });

    expect(mockEngine.createHook).toHaveBeenCalledWith("sess-abc", {
      label: "train-model",
      mode: "once",
      prompt: "Summarize metrics",
      ttlSeconds: undefined,
      cooldownSeconds: undefined,
      maxFires: undefined,
      notifyOnTimeout: true,
    });
    expect(res.isError).toBeUndefined();
    const out = res.content[0].text;
    expect(out).toContain("http://127.0.0.1:18790/hooks/hk_0123456789abcdef0123456789abcdef");
    expect(out).toContain("wapi-hook run");
    expect(out).toContain("curl");
  });

  it("lists active hooks cleanly and handles empty state", async () => {
    const factory = registerHookTool("sess-abc", mockEngine);
    factory(mockPi);

    const emptyRes = await registeredTool.execute("call-2", { action: "list" });
    expect(emptyRes.content[0].text).toContain("No active hooks for this session.");

    mockEngine.listHooks.mockResolvedValueOnce([
      {
        id: "hk_0123456789abcdef0123456789abcdef",
        label: "watcher",
        mode: "persistent",
        prompt: "Inspect alert",
        expiresAt: "2026-12-03T12:00:00.000Z",
        cooldownSeconds: 15,
        maxFires: 10,
        fireCount: 2,
      },
    ]);

    const listRes = await registeredTool.execute("call-3", { action: "list" });
    expect(listRes.content[0].text).toContain("hk_0123456789abcdef0123456789abcdef");
    expect(listRes.content[0].text).toContain("watcher");
    expect(listRes.content[0].text).toContain("persistent");
    expect(listRes.content[0].text).toContain("Fires: 2/10");
  });

  it("cancels hooks and returns errors for missing or unknown IDs", async () => {
    const factory = registerHookTool("sess-abc", mockEngine);
    factory(mockPi);

    const missingId = await registeredTool.execute("call-4", { action: "cancel" });
    expect(missingId.isError).toBe(true);

    const okCancel = await registeredTool.execute("call-5", {
      action: "cancel",
      id: "hk_0123456789abcdef0123456789abcdef",
    });
    expect(mockEngine.cancelHook).toHaveBeenCalledWith(
      "sess-abc",
      "hk_0123456789abcdef0123456789abcdef"
    );
    expect(okCancel.isError).toBeUndefined();
    expect(okCancel.content[0].text).toContain("cancelled");

    mockEngine.cancelHook.mockResolvedValueOnce(false);
    const notFound = await registeredTool.execute("call-6", {
      action: "cancel",
      id: "hk_unknown",
    });
    expect(notFound.isError).toBe(true);
  });
});
