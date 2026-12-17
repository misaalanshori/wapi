import path from "node:path";
import { describe, it, expect } from "vitest";
import { formatSkillsForPrompt, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

describe("bundled WAPI agent skills", () => {
  const skillsDir = path.resolve("pi-agent-home/skills");

  it("loads all WAPI tool skills with zero diagnostics and valid Agent Skills metadata", () => {
    const { skills, diagnostics } = loadSkillsFromDir({
      dir: skillsDir,
      source: "user",
    });

    expect(diagnostics).toEqual([]);

    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual([
      "chat-history",
      "group-info",
      "hooks",
      "poll-results",
      "react",
      "schedule",
      "send-contact",
      "send-file",
      "send-location",
      "send-message",
      "send-poll",
      "sqlite-storage",
    ]);

    const expectedTools: Record<string, string> = {
      "sqlite-storage": "sqlite_storage",
      "group-info": "group_info",
      hooks: "hook",
      "poll-results": "poll_results",
      react: "react",
      schedule: "schedule",
      "chat-history": "chat_history",
      "send-contact": "send_contact",
      "send-file": "send_file",
      "send-location": "send_location",
      "send-message": "send_message",
      "send-poll": "send_poll",
    };

    for (const skill of skills) {
      expect(path.basename(skill.baseDir)).toBe(skill.name);
      expect(skill.disableModelInvocation).toBe(false);
      expect(skill.description.trim().length).toBeGreaterThan(0);
      expect(skill.description.length).toBeLessThanOrEqual(1024);

      const toolName = expectedTools[skill.name];
      expect(toolName).toBeDefined();
      expect(skill.description).toContain(toolName);
    }

    const promptXml = formatSkillsForPrompt(skills);
    expect(promptXml).toContain("<available_skills>");
    for (const skill of skills) {
      expect(promptXml).toContain(`<name>${skill.name}</name>`);
    }
  });
});
