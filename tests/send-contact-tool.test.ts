import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildVcard, registerSendContactTool, type SendContactSender } from "../src/send-contact-tool.js";
import { parseVcardSummary } from "../src/message-extractor.js";

describe("registerSendContactTool & buildVcard", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockSender: SendContactSender & { sendContact: ReturnType<typeof vi.fn> };
  const chatJid = "group-1@g.us";

  beforeEach(() => {
    registeredTool = undefined;
    mockSender = {
      sendContact: vi.fn().mockResolvedValue("contact-out-1"),
    };
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
  });

  it("builds valid vCard 3.0 round-trippable by parseVcardSummary", () => {
    const vcard = buildVcard({
      fullName: "Alice Dev",
      phone: "+62 812-3456-789",
      email: "alice@example.com",
      org: "OpenDesign",
    });
    expect(vcard).toContain("BEGIN:VCARD");
    expect(vcard).toContain("FN:Alice Dev");
    expect(vcard).toContain("waid=628123456789:+62 812-3456-789");
    expect(parseVcardSummary(vcard)).toBe("Alice Dev (+62 812-3456-789, alice@example.com, OpenDesign)");
  });

  it("sends single and multi-contact bundles cleanly", async () => {
    const quotedObj = {
      key: { remoteJid: chatJid, id: "m-ask", fromMe: false },
      message: { conversation: "Who is on call?" },
    };
    const factory = registerSendContactTool(
      chatJid,
      mockSender,
      () => true,
      (id) => (id === "m-ask" ? quotedObj : null)
    );
    factory(mockPi);

    const single = await registeredTool.execute("c1", {
      fullName: "Alice",
      phone: "+628111111",
      replyToMessageId: "m-ask",
    });
    expect(single.isError).toBeUndefined();
    expect(mockSender.sendContact).toHaveBeenCalledWith(chatJid, {
      displayName: "Alice",
      contacts: [{ displayName: "Alice", vcard: expect.stringContaining("FN:Alice") }],
      quoted: quotedObj,
    });

    const multi = await registeredTool.execute("c2", {
      contacts: [
        { fullName: "Bob", phone: "+628222222" },
        { fullName: "Cara", phone: "+628333333" },
      ],
    });
    expect(multi.isError).toBeUndefined();
    expect(mockSender.sendContact).toHaveBeenLastCalledWith(chatJid, {
      displayName: "Bob and 1 more",
      contacts: [
        { displayName: "Bob", vcard: expect.stringContaining("FN:Bob") },
        { displayName: "Cara", vcard: expect.stringContaining("FN:Cara") },
      ],
    });
  });

  it("validates missing contact fields, bad phone numbers, and paused epoch", async () => {
    let active = true;
    const factory = registerSendContactTool(chatJid, mockSender, () => active);
    factory(mockPi);

    expect((await registeredTool.execute("e1", {})).isError).toBe(true);
    expect(
      (await registeredTool.execute("e2", { fullName: "Alice", phone: "abc" })).isError
    ).toBe(true);

    active = false;
    expect(
      (await registeredTool.execute("e3", { fullName: "Alice", phone: "+628111" })).isError
    ).toBe(true);
    expect(mockSender.sendContact).not.toHaveBeenCalled();
  });
});
