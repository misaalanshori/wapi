import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerSendPollTool, type SendPollSender } from "../src/send-poll-tool.js";

describe("registerSendPollTool", () => {
  let mockPi: any;
  let registeredTool: any;
  let mockSender: SendPollSender & { sendPoll: ReturnType<typeof vi.fn> };
  const chatJid = "group-1@g.us";

  beforeEach(() => {
    registeredTool = undefined;
    mockSender = {
      sendPoll: vi.fn().mockResolvedValue("poll-out-1"),
    };
    mockPi = {
      registerTool: vi.fn((tool: any) => {
        registeredTool = tool;
      }),
    };
  });

  it("registers send_poll tool without exposing chatJid", () => {
    const factory = registerSendPollTool(chatJid, mockSender);
    factory(mockPi);

    expect(registeredTool.name).toBe("send_poll");
    expect(registeredTool.parameters.properties.question).toBeDefined();
    expect(registeredTool.parameters.properties.options).toBeDefined();
    expect(registeredTool.parameters.properties.chatJid).toBeUndefined();
  });

  it("sends single-choice poll by default and supports multi-choice + maxSelections", async () => {
    const factory = registerSendPollTool(chatJid, mockSender, () => true);
    factory(mockPi);

    const single = await registeredTool.execute("c1", {
      question: "Lunch spot?",
      options: ["Sushi", " Ramen ", "Sushi"], // deduplicates Sushi case-insensitively
    });
    expect(single.isError).toBeUndefined();
    expect(mockSender.sendPoll).toHaveBeenCalledWith(chatJid, {
      question: "Lunch spot?",
      values: ["Sushi", "Ramen"],
      selectableCount: 1,
    });

    const multi = await registeredTool.execute("c2", {
      question: "Free days?",
      options: ["Mon", "Tue", "Wed"],
      allowMultiple: true,
    });
    expect(multi.isError).toBeUndefined();
    expect(mockSender.sendPoll).toHaveBeenLastCalledWith(chatJid, {
      question: "Free days?",
      values: ["Mon", "Tue", "Wed"],
      selectableCount: 0,
    });

    const capped = await registeredTool.execute("c3", {
      question: "Top 2 picks?",
      options: ["A", "B", "C"],
      allowMultiple: true,
      maxSelections: 2,
    });
    expect(capped.isError).toBeUndefined();
    expect(mockSender.sendPoll).toHaveBeenLastCalledWith(chatJid, {
      question: "Top 2 picks?",
      values: ["A", "B", "C"],
      selectableCount: 2,
    });
  });

  it("validates empty question, option count bounds (2..12), maxSelections, and paused epoch", async () => {
    let active = true;
    const factory = registerSendPollTool(chatJid, mockSender, () => active);
    factory(mockPi);

    const emptyQ = await registeredTool.execute("bad-q", {
      question: "   ",
      options: ["Yes", "No"],
    });
    expect(emptyQ.isError).toBe(true);

    const tooFew = await registeredTool.execute("few", {
      question: "Pick?",
      options: ["Only one", "only one"],
    });
    expect(tooFew.isError).toBe(true);
    expect(tooFew.content[0].text).toContain("between 2 and 12");

    const tooMany = await registeredTool.execute("many", {
      question: "13 options?",
      options: Array.from({ length: 13 }, (_, i) => `Opt ${i + 1}`),
    });
    expect(tooMany.isError).toBe(true);

    const badMax = await registeredTool.execute("bad-max", {
      question: "Pick?",
      options: ["A", "B"],
      maxSelections: 3,
    });
    expect(badMax.isError).toBe(true);

    active = false;
    const paused = await registeredTool.execute("paused", {
      question: "Still active?",
      options: ["Yes", "No"],
    });
    expect(paused.isError).toBe(true);
    expect(mockSender.sendPoll).not.toHaveBeenCalled();
  });

  it("supports replyToMessageId quoting and errors when messageId is missing", async () => {
    const quotedObj = {
      key: { remoteJid: chatJid, id: "msg-req-poll", fromMe: false },
      message: { conversation: "Make a poll for dinner" },
    };
    const factory = registerSendPollTool(
      chatJid,
      mockSender,
      () => true,
      (id) => (id === "msg-req-poll" ? quotedObj : null)
    );
    factory(mockPi);

    const missing = await registeredTool.execute("miss", {
      question: "Dinner?",
      options: ["Pizza", "Tacos"],
      replyToMessageId: "nope",
    });
    expect(missing.isError).toBe(true);
    expect(mockSender.sendPoll).not.toHaveBeenCalled();

    const ok = await registeredTool.execute("ok", {
      question: "Dinner?",
      options: ["Pizza", "Tacos"],
      replyToMessageId: "msg-req-poll",
    });
    expect(ok.isError).toBeUndefined();
    expect(mockSender.sendPoll).toHaveBeenCalledWith(chatJid, {
      question: "Dinner?",
      values: ["Pizza", "Tacos"],
      selectableCount: 1,
      quoted: quotedObj,
    });
  });
});
