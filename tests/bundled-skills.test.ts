import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { formatSkillsForPrompt, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { buildDefaultPreamble } from "../src/agent-session-manager.js";

describe("bundled WAPI agent skills", () => {
  const skillsDir = path.resolve("pi-agent-home/skills");

  it("loads all 21 WAPI tool and container utility skills with zero diagnostics", () => {
    const { skills, diagnostics } = loadSkillsFromDir({
      dir: skillsDir,
      source: "user",
    });

    expect(diagnostics).toEqual([]);

    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual([
      "audio-transcription",
      "background-jobs-tmux",
      "chat-history",
      "data-and-diagrams",
      "documents-and-office",
      "files-search-archives",
      "group-info",
      "hooks",
      "media-audio-video",
      "network-and-diagnostics",
      "no-reply",
      "poll-results",
      "react",
      "schedule",
      "send-contact",
      "send-file",
      "send-location",
      "send-message",
      "send-poll",
      "sqlite-storage",
      "web-browser-research",
    ]);

    const expectedTools: Record<string, string> = {
      "sqlite-storage": "sqlite_storage",
      "group-info": "group_info",
      hooks: "hook",
      "poll-results": "poll_results",
      react: "react",
      schedule: "schedule",
      "chat-history": "chat_history",
      "no-reply": "no_reply",
      "send-contact": "send_contact",
      "send-file": "send_file",
      "send-location": "send_location",
      "send-message": "send_message",
      "send-poll": "send_poll",
    };

    const expectedUtilities: Record<string, string[]> = {
      "web-browser-research": [
        "Playwright",
        "Selenium",
        "wapi-render",
        "trafilatura",
        "beautifulsoup4",
        "lxml",
        "cheerio",
        "httpx",
        "axios",
        "httpie",
        "aria2c",
        "lynx",
        "w3m",
      ],
      "documents-and-office": [
        "pdfplumber",
        "pymupdf",
        "pdftotext",
        "pdftoppm",
        "pdfinfo",
        "qpdf",
        "python-docx",
        "python-pptx",
        "openpyxl",
        "pandoc",
        "wapi-render",
        "icalendar",
        "dateparser",
      ],
      "media-audio-video": [
        "wapi-tts",
        "edge-tts",
        "espeak-ng",
        "wapi-transcript",
        "yt-dlp",
        "ffmpeg",
        "ffprobe",
        "sox",
        "tesseract",
        "pytesseract",
        "imagemagick",
        "Pillow",
        "exiftool",
        "qrencode",
        "zbarimg",
      ],
      "data-and-diagrams": [
        "duckdb",
        "pandas",
        "openpyxl",
        "sqlite3",
        "jq",
        "yq",
        "pyyaml",
        "bc",
        "matplotlib",
        "graphviz",
        "dot",
        "wapi-render",
        "rich",
        "tqdm",
      ],
      "files-search-archives": [
        "rg",
        "fd",
        "fzf",
        "tree",
        "file",
        "xxd",
        "hexdump",
        "unzip",
        "zip",
        "7z",
        "zstd",
        "brotli",
        "rsync",
        "git",
        "venv",
        "make",
        "g++",
      ],
      "network-and-diagnostics": [
        "dig",
        "nslookup",
        "whois",
        "nc",
        "mtr",
        "traceroute",
        "nmap",
        "httpie",
        "curl",
        "wget",
        "aria2c",
        "htop",
      ],
      "background-jobs-tmux": ["tmux", "wapi-hook", "htop", "venv"],
      "audio-transcription": ["wapi-asr", "large-v3-turbo"],
    };

    for (const skill of skills) {
      expect(path.basename(skill.baseDir)).toBe(skill.name);
      expect(skill.disableModelInvocation).toBe(false);
      expect(skill.description.trim().length).toBeGreaterThan(0);
      expect(skill.description.length).toBeLessThanOrEqual(1024);

      const toolName = expectedTools[skill.name];
      if (toolName) {
        expect(skill.description).toContain(toolName);
      }

      const utils = expectedUtilities[skill.name];
      if (utils) {
        const content = fs.readFileSync(skill.filePath, "utf8");
        for (const utilToken of utils) {
          expect(content).toContain(utilToken);
        }
      }
    }

    const promptXml = formatSkillsForPrompt(skills);
    expect(promptXml).toContain("<available_skills>");
    for (const skill of skills) {
      expect(promptXml).toContain(`<name>${skill.name}</name>`);
    }

    const sqliteSkill = skills.find((s) => s.name === "sqlite-storage")!;
    const sqliteContent = fs.readFileSync(sqliteSkill.filePath, "utf8");
    expect(sqliteContent).toContain("bookmarks");
  });

  it("includes offline ASR guidance in buildDefaultPreamble only when asrEnabled is true", () => {
    const info = { chatJid: "62812345@s.whatsapp.net", isGroup: false, sessionId: "sess-1" };
    const withoutAsr = buildDefaultPreamble(info, "Asia/Jakarta", undefined, false);
    expect(withoutAsr).not.toContain("wapi-asr");
    expect(withoutAsr).not.toContain("audio-transcription");

    const withAsr = buildDefaultPreamble(info, "Asia/Jakarta", undefined, true);
    expect(withAsr).toContain("wapi-asr");
    expect(withAsr).toContain("audio-transcription");
  });
});
