import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerReactTool, type ReactSender } from "../src/react-tool.js";

describe("registerReactTool", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockSender: ReactSender & { sendReaction: ReturnType<typeof vi.fn> };
  const chatJid = "chat-1@g.us";

  beforeEach(() => {
    registeredTool = undefined;
    mockSender = {
      sendReaction: vi.fn().mockResolvedValue("react-out-1"),
    };
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
  });

  it("registers react tool with messageId and emoji parameters", () => {
    const factory = registerReactTool(chatJid, mockSender, () => null);
    factory(mockPi);

    expect(registeredTool.name).toBe("react");
    expect(registeredTool.parameters.properties.messageId).toBeDefined();
    expect(registeredTool.parameters.properties.emoji).toBeDefined();
    expect(registeredTool.parameters.properties.chatJid).toBeUndefined();
  });

  it("sends emoji reaction when target message key resolves in the bound chat", async () => {
    const targetKey = {
      remoteJid: chatJid,
      id: "msg-target-1",
      fromMe: false,
      participant: "111@s.whatsapp.net",
    };
    const factory = registerReactTool(
      chatJid,
      mockSender,
      (id) => (id === "msg-target-1" ? targetKey : null),
      () => true
    );
    factory(mockPi);

    const res = await registeredTool.execute("call-1", {
      messageId: "msg-target-1",
      emoji: " 👍 ",
    });

    expect(mockSender.sendReaction).toHaveBeenCalledWith(chatJid, targetKey, "👍");
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("Reacted with 👍");
    expect(res.content[0].text).toContain("react-out-1");
  });

  it("clears reaction when emoji is empty string", async () => {
    const targetKey = { remoteJid: chatJid, id: "msg-target-2", fromMe: false };
    const factory = registerReactTool(chatJid, mockSender, () => targetKey, () => true);
    factory(mockPi);

    const res = await registeredTool.execute("call-clear", {
      messageId: "msg-target-2",
      emoji: "",
    });

    expect(mockSender.sendReaction).toHaveBeenCalledWith(chatJid, targetKey, "");
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("Cleared reaction");
  });

  it("returns error when messageId cannot be resolved in this chat", async () => {
    const factory = registerReactTool(chatJid, mockSender, () => null, () => true);
    factory(mockPi);

    const res = await registeredTool.execute("call-missing", {
      messageId: "other-chat-msg",
      emoji: "👀",
    });

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("was not found in this chat");
    expect(mockSender.sendReaction).not.toHaveBeenCalled();
  });

  it("refuses to react when session epoch is inactive", async () => {
    const factory = registerReactTool(
      chatJid,
      mockSender,
      () => ({ remoteJid: chatJid, id: "msg-1", fromMe: false }),
      () => false
    );
    factory(mockPi);

    const res = await registeredTool.execute("call-stale", {
      messageId: "msg-1",
      emoji: "✅",
    });

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("no longer active");
    expect(mockSender.sendReaction).not.toHaveBeenCalled();
  });
});
