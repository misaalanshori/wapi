import { describe, it, expect, beforeEach, vi } from "vitest";
import { SessionGatekeeper } from "../src/session-gatekeeper.js";
import { SessionRegistry } from "../src/session-registry.js";
import Database from "better-sqlite3";

describe("SessionGatekeeper", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let gatekeeper: SessionGatekeeper;
  let mockSessionExists: (uuid: string) => boolean;

  const SECRET = "secretword9330";

  beforeEach(() => {
    db = new Database(":memory:");
    registry = new SessionRegistry(db);
    mockSessionExists = vi.fn().mockImplementation((uuid: string) => uuid === "11112222-3333-4444-a555-666677778888");

    gatekeeper = new SessionGatekeeper({
      secretWord: SECRET,
      registry,
      sessionExistsOnDisk: mockSessionExists,
    });
  });

  describe("Uninitialized chat", () => {
    const chatJid = "chat-new@s.whatsapp.net";

    it("silently drops ordinary messages", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "Hello assistant?",
      });
      expect(decision.type).toBe("drop");
    });

    it("silently drops /help", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/help",
      });
      expect(decision.type).toBe("drop");
    });

    it("silently drops /stop, /cancel, /compact, and /think", async () => {
      for (const cmd of ["/stop", "/cancel", "/compact", "/think high"]) {
        const decision = await gatekeeper.handleMessage({
          chatJid,
          senderJid: "user@s.whatsapp.net",
          text: cmd,
        });
        expect(decision.type).toBe("drop");
      }
    });

    it("silently drops /init-session with wrong secret", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/init-session wrongpassword",
      });
      expect(decision.type).toBe("drop");
    });

    it("silently drops /init-session with no arguments", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/init-session",
      });
      expect(decision.type).toBe("drop");
    });

    it("creates a new session when /init-session has correct secret and no UUID", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: `/init-session ${SECRET}`,
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("session started");
        expect(decision.sessionId).toBeDefined();
      }

      const active = registry.findActiveByChatJid(chatJid);
      expect(active).not.toBeNull();
    });

    it("silently drops /init-session when UUID is provided but does not exist on disk", async () => {
      const nonexistentUuid = "00000000-0000-0000-0000-000000000000";
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: `/init-session ${SECRET} ${nonexistentUuid}`,
      });
      expect(decision.type).toBe("drop");
    });

    it("resumes session when UUID is provided and exists on disk", async () => {
      const validUuid = "11112222-3333-4444-a555-666677778888";
      // First insert an initial paused session record in registry
      registry.createSession(validUuid, "old-chat@s.whatsapp.net");
      registry.pauseSession(validUuid);

      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: `/init-session ${SECRET} ${validUuid}`,
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("resumed");
        expect(decision.sessionId).toBe(validUuid);
      }

      const active = registry.findActiveByChatJid(chatJid);
      expect(active?.id).toBe(validUuid);
    });
  });

  describe("Active chat", () => {
    const chatJid = "chat-active@s.whatsapp.net";
    const sessionId = "active-uuid-1234-5678-9012-345678901234";

    beforeEach(() => {
      registry.createSession(sessionId, chatJid);
    });

    it("pauses session when receiving /deinit-session", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/deinit-session",
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("session paused");
        expect(decision.text).toContain(sessionId);
      }

      expect(registry.findActiveByChatJid(chatJid)).toBeNull();
      expect(registry.findById(sessionId)?.status).toBe("paused");
    });

    it("replies that session is already active if /init-session is sent", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: `/init-session ${SECRET}`,
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("already active");
        expect(decision.text).toContain(sessionId);
      }
    });

    it("returns formatted session status when receiving /session", async () => {
      const mockStatusHandler = vi.fn().mockResolvedValue("*Session Status*\n• ID: test-session");
      const gk = new SessionGatekeeper({
        secretWord: SECRET,
        registry,
        sessionExistsOnDisk: () => true,
        onSessionStatus: mockStatusHandler,
      });

      const decision = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/session",
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("*Session Status*");
      }
      expect(mockStatusHandler).toHaveBeenCalledWith(sessionId, chatJid);
    });

    it("returns formatted ollama reply when receiving /ollama or /ollama-status", async () => {
      const mockOllamaHandler = vi.fn().mockResolvedValue("🦙 *Ollama Status*\n• Local: Connected");
      const gk = new SessionGatekeeper({
        secretWord: SECRET,
        registry,
        sessionExistsOnDisk: () => true,
        onOllamaCommand: mockOllamaHandler,
      });

      const decision = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/ollama status",
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("Ollama Status");
      }
      expect(mockOllamaHandler).toHaveBeenCalledWith("/ollama status", chatJid);
    });

    it("returns steer decision when receiving /steer with instructions", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/steer you can stop now and summarize",
      });

      expect(decision.type).toBe("steer");
      if (decision.type === "steer") {
        expect(decision.sessionId).toBe(sessionId);
        expect(decision.text).toBe("you can stop now and summarize");
      }
    });

    it("handles @mention with /steer in groups", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "@bot /steer abort current search",
      });

      expect(decision.type).toBe("steer");
      if (decision.type === "steer") {
        expect(decision.text).toBe("abort current search");
      }
    });

    it("replies with usage instructions when /steer is called with no arguments", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/steer",
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.text).toContain("Please provide steering instructions");
      }
    });

    it("returns formatted command reference when receiving /help without leaking secret", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/help",
      });

      expect(decision.type).toBe("reply");
      if (decision.type === "reply") {
        expect(decision.sessionId).toBe(sessionId);
        expect(decision.text).toContain("/help");
        expect(decision.text).toContain("/init-session <secret> [uuid]");
        expect(decision.text).toContain("/deinit-session");
        expect(decision.text).toContain("/session");
        expect(decision.text).toContain("/steer <instructions>");
        expect(decision.text).toContain("/stop");
        expect(decision.text).toContain("/compact");
        expect(decision.text).toContain("/think");
        expect(decision.text).toContain("/ollama");
        expect(decision.text).toContain("/ollama status");
        expect(decision.text).toContain("/ollama models");
        expect(decision.text).toContain("/ollama info");
        expect(decision.text).toContain("*Reaction Shortcuts*");
        expect(decision.text).toContain("❌");
        expect(decision.text).toContain("📌");
        expect(decision.text).toContain("🔁");
        expect(decision.text).not.toContain(SECRET);
      }
    });

    it("handles /help with case variations, surrounding whitespace, and group @mention prefix", async () => {
      const whitespaceDecision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "  /HELP  ",
      });
      expect(whitespaceDecision.type).toBe("reply");
      if (whitespaceDecision.type === "reply") {
        expect(whitespaceDecision.text).toContain("*Available WAPI Commands*");
      }

      const mentionDecision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "@bot /help",
      });
      expect(mentionDecision.type).toBe("reply");
      if (mentionDecision.type === "reply") {
        expect(mentionDecision.text).toContain("*Available WAPI Commands*");
      }
    });

    it("forwards /help with trailing words as a normal prompt instead of swallowing it", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/help me fix this",
      });

      expect(decision.type).toBe("forward");
      if (decision.type === "forward") {
        expect(decision.sessionId).toBe(sessionId);
        expect(decision.text).toBe("/help me fix this");
      }
    });

    it("routes /stop, /cancel, /compact, and /think in active sessions", async () => {
      const onStop = vi.fn().mockResolvedValue("Stopped active turn");
      const onCompact = vi.fn().mockResolvedValue("Compacted!");
      const onThink = vi.fn().mockResolvedValue("Thinking set to high");

      const gk = new SessionGatekeeper({
        secretWord: SECRET,
        registry,
        sessionExistsOnDisk: () => true,
        onStop,
        onCompact,
        onThink,
      });

      const stopRes = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "@bot /stop",
      });
      expect(stopRes).toEqual({ type: "reply", text: "Stopped active turn", sessionId });
      expect(onStop).toHaveBeenCalledWith(sessionId, chatJid);

      const cancelRes = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/cancel",
      });
      expect(cancelRes).toEqual({ type: "reply", text: "Stopped active turn", sessionId });
      expect(onStop).toHaveBeenCalledTimes(2);

      const compactRes = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/compact keep postgres schema details",
      });
      expect(compactRes).toEqual({ type: "reply", text: "Compacted!", sessionId });
      expect(onCompact).toHaveBeenCalledWith(sessionId, chatJid, "keep postgres schema details");

      const thinkRes = await gk.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "/think high",
      });
      expect(thinkRes).toEqual({ type: "reply", text: "Thinking set to high", sessionId });
      expect(onThink).toHaveBeenCalledWith(sessionId, chatJid, "high");
    });

    it("forwards normal messages to the agent", async () => {
      const decision = await gatekeeper.handleMessage({
        chatJid,
        senderJid: "user@s.whatsapp.net",
        text: "What is the weather today?",
      });

      expect(decision.type).toBe("forward");
      if (decision.type === "forward") {
        expect(decision.sessionId).toBe(sessionId);
        expect(decision.text).toBe("What is the weather today?");
      }
    });
  });
});
