import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerSendMessageTool, type SendMessageSender } from "../src/send-message-tool.js";

describe("registerSendMessageTool", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockSender: SendMessageSender & { sendMessage: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    registeredTool = undefined;
    mockSender = {
      sendMessage: vi.fn().mockResolvedValue("msg-out-1"),
    };
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
  });

  it("registers send_message tool with text parameter and no chatJid parameter", () => {
    const factory = registerSendMessageTool("chat-1@s.whatsapp.net", mockSender);
    factory(mockPi);

    expect(mockPi.registerTool).toHaveBeenCalledTimes(1);
    expect(registeredTool.name).toBe("send_message");
    expect(registeredTool.parameters.properties.text).toBeDefined();
    expect(registeredTool.parameters.properties.chatJid).toBeUndefined();
  });

  it("strips TimeAware tags, sends to bound chatJid, invokes onSent, and returns confirmation", async () => {
    const onSent = vi.fn();
    const factory = registerSendMessageTool(
      "chat-1@s.whatsapp.net",
      mockSender,
      () => true,
      onSent
    );
    factory(mockPi);

    const result = await registeredTool.execute("call-1", {
      text: "<TimeAware>2026-12-02T20:00:00+07:00</TimeAware>\n\nClean hello @628123",
    });

    expect(mockSender.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockSender.sendMessage).toHaveBeenCalledWith(
      "chat-1@s.whatsapp.net",
      "Clean hello @628123"
    );
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith("Clean hello @628123");
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Message successfully sent to WhatsApp");
    expect(result.content[0].text).toContain("msg-out-1");
  });

  it("chunks long messages exceeding 4000 characters sequentially", async () => {
    mockSender.sendMessage
      .mockResolvedValueOnce("chunk-id-1")
      .mockResolvedValueOnce("chunk-id-2");
    const onSent = vi.fn();

    const factory = registerSendMessageTool("chat-1@g.us", mockSender, () => true, onSent);
    factory(mockPi);

    const para1 = "A".repeat(2500);
    const para2 = "B".repeat(2500);
    const fullText = `${para1}\n\n${para2}`;

    const result = await registeredTool.execute("call-2", { text: fullText });

    expect(mockSender.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockSender.sendMessage).toHaveBeenNthCalledWith(1, "chat-1@g.us", para1);
    expect(mockSender.sendMessage).toHaveBeenNthCalledWith(2, "chat-1@g.us", para2);
    expect(onSent).toHaveBeenCalledWith(fullText);
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("2 chunks");
    expect(result.content[0].text).toContain("chunk-id-1");
    expect(result.content[0].text).toContain("chunk-id-2");
  });

  it("rejects empty, whitespace-only, or TimeAware-only messages without sending", async () => {
    const onSent = vi.fn();
    const factory = registerSendMessageTool(
      "chat-1@s.whatsapp.net",
      mockSender,
      () => true,
      onSent
    );
    factory(mockPi);

    for (const badText of ["", "   \n\t ", "<TimeAware>2026-12-02</TimeAware>   "]) {
      const res = await registeredTool.execute("call-empty", { text: badText });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain("Cannot send an empty message");
    }

    expect(mockSender.sendMessage).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it("refuses to send when isActiveEpoch returns false initially", async () => {
    const onSent = vi.fn();
    const factory = registerSendMessageTool(
      "chat-1@s.whatsapp.net",
      mockSender,
      () => false,
      onSent
    );
    factory(mockPi);

    const result = await registeredTool.execute("call-stale", { text: "Should not go through" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Session is no longer active");
    expect(mockSender.sendMessage).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it("aborts remaining chunks if isActiveEpoch flips to false mid-send", async () => {
    let active = true;
    mockSender.sendMessage.mockImplementation(async () => {
      active = false;
      return "chunk-1-sent";
    });
    const onSent = vi.fn();

    const factory = registerSendMessageTool(
      "chat-1@g.us",
      mockSender,
      () => active,
      onSent
    );
    factory(mockPi);

    const para1 = "C".repeat(2500);
    const para2 = "D".repeat(2500);
    const result = await registeredTool.execute("call-mid-pause", {
      text: `${para1}\n\n${para2}`,
    });

    expect(mockSender.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockSender.sendMessage).toHaveBeenCalledWith("chat-1@g.us", para1);
    expect(onSent).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("paused or rebound mid-send");
  });

  it("catches transport errors and returns isError without calling onSent", async () => {
    mockSender.sendMessage.mockRejectedValue(new Error("Socket closed"));
    const onSent = vi.fn();

    const factory = registerSendMessageTool(
      "chat-1@s.whatsapp.net",
      mockSender,
      () => true,
      onSent
    );
    factory(mockPi);

    const result = await registeredTool.execute("call-err", { text: "Hello?" });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Socket closed");
    expect(onSent).not.toHaveBeenCalled();
  });

  it("passes quoted message only on chunk 1 when replyToMessageId is provided, and errors on missing ID", async () => {
    mockSender.sendMessage
      .mockResolvedValueOnce("q-chunk-1")
      .mockResolvedValueOnce("q-chunk-2");
    const quotedObj = {
      key: { remoteJid: "chat-1@g.us", id: "orig-1", fromMe: false },
      message: { conversation: "Original question" },
    };

    const factory = registerSendMessageTool(
      "chat-1@g.us",
      mockSender,
      () => true,
      undefined,
      (id) => (id === "orig-1" ? quotedObj : null)
    );
    factory(mockPi);

    const missingRes = await registeredTool.execute("call-missing", {
      text: "Hello",
      replyToMessageId: "unknown-id",
    });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.content[0].text).toContain('Message ID "unknown-id" was not found');
    expect(mockSender.sendMessage).not.toHaveBeenCalled();

    const longText = `${"X".repeat(2500)}\n\n${"Y".repeat(2500)}`;
    const okRes = await registeredTool.execute("call-quoted", {
      text: longText,
      replyToMessageId: "orig-1",
    });
    expect(okRes.isError).toBeUndefined();
    expect(mockSender.sendMessage).toHaveBeenCalledTimes(2);
    expect(mockSender.sendMessage).toHaveBeenNthCalledWith(1, "chat-1@g.us", "X".repeat(2500), {
      quoted: quotedObj,
    });
    expect(mockSender.sendMessage).toHaveBeenNthCalledWith(2, "chat-1@g.us", "Y".repeat(2500));
  });
});
