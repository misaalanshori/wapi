import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerSendLocationTool, type SendLocationSender } from "../src/send-location-tool.js";

describe("registerSendLocationTool", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockSender: SendLocationSender & { sendLocation: ReturnType<typeof vi.fn> };
  const chatJid = "chat-1@s.whatsapp.net";

  beforeEach(() => {
    registeredTool = undefined;
    mockSender = {
      sendLocation: vi.fn().mockResolvedValue("loc-out-1"),
    };
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
  });

  it("sends valid location pin with optional metadata and replyToMessageId", async () => {
    const quotedObj = {
      key: { remoteJid: chatJid, id: "m-where", fromMe: false },
      message: { conversation: "Where are we meeting?" },
    };
    const factory = registerSendLocationTool(
      chatJid,
      mockSender,
      () => true,
      (id) => (id === "m-where" ? quotedObj : null)
    );
    factory(mockPi);

    const res = await registeredTool.execute("c1", {
      latitude: -6.208763,
      longitude: 106.845599,
      name: "Monas",
      address: "Jakarta Pusat",
      replyToMessageId: "m-where",
    });

    expect(res.isError).toBeUndefined();
    expect(mockSender.sendLocation).toHaveBeenCalledWith(chatJid, {
      latitude: -6.208763,
      longitude: 106.845599,
      name: "Monas",
      address: "Jakarta Pusat",
      quoted: quotedObj,
    });
    expect(res.content[0].text).toContain("loc-out-1");
  });

  it("validates coordinate ranges, missing replyToMessageId, and paused epoch", async () => {
    let active = true;
    const factory = registerSendLocationTool(chatJid, mockSender, () => active, () => null);
    factory(mockPi);

    const badLat = await registeredTool.execute("c-lat", { latitude: 95, longitude: 0 });
    expect(badLat.isError).toBe(true);

    const badLng = await registeredTool.execute("c-lng", { latitude: 0, longitude: -181 });
    expect(badLng.isError).toBe(true);

    const badQuote = await registeredTool.execute("c-q", {
      latitude: 1,
      longitude: 2,
      replyToMessageId: "unknown",
    });
    expect(badQuote.isError).toBe(true);

    active = false;
    const stale = await registeredTool.execute("c-stale", { latitude: 1, longitude: 2 });
    expect(stale.isError).toBe(true);
    expect(mockSender.sendLocation).not.toHaveBeenCalled();
  });
});
