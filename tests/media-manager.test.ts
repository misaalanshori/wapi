import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MediaManager } from "../src/media-manager.js";
import fs from "fs/promises";
import path from "path";
import os from "os";

describe("MediaManager", () => {
  let tmpDir: string;
  let manager: MediaManager;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "wapi-mediamgr-"));
    manager = new MediaManager({
      dataDir: tmpDir,
      maxMediaPerSession: 3,
      maxBytes: 1024 * 1024, // 1MB
    });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("saves media buffer to sessions/<uuid>/media/<messageId>.<ext>", async () => {
    const sessionId = "uuid-med-1";
    const messageId = "msg-999";
    const sampleBuffer = Buffer.from("fake-jpeg-data");

    const result = await manager.saveMedia(sessionId, messageId, sampleBuffer, "image/jpeg");

    expect(result.filePath).toContain(path.join("sessions", sessionId, "media", "msg-999.jpg"));
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.base64Data).toBe(sampleBuffer.toString("base64"));

    const exists = await fs.access(result.filePath).then(() => true).catch(() => false);
    expect(exists).toBe(true);

    const savedContent = await fs.readFile(result.filePath);
    expect(savedContent).toEqual(sampleBuffer);
  });

  it("prunes oldest media files when exceeding maxMediaPerSession", async () => {
    const sessionId = "uuid-prune";

    for (let i = 0; i < 5; i++) {
      await manager.saveMedia(
        sessionId,
        `msg-${i}`,
        Buffer.from(`data-${i}`),
        "image/png"
      );
      // Ensure distinct timestamps
      await new Promise((r) => setTimeout(r, 10));
    }

    const mediaDir = path.join(tmpDir, "sessions", sessionId, "media");
    const files = await fs.readdir(mediaDir);

    expect(files.length).toBeLessThanOrEqual(3);
  });

  it("downloads and saves image using provided download function", async () => {
    const sessionId = "uuid-dl";
    const mockBuffer = Buffer.from("downloaded-image-bytes");
    const mockDownloadFn = vi.fn().mockResolvedValue(mockBuffer);

    const customManager = new MediaManager({
      dataDir: tmpDir,
      downloadFn: mockDownloadFn,
    });

    const mockRawMsg: any = {
      key: { id: "dl-msg-1" },
      message: {
        imageMessage: {
          mimetype: "image/png",
        },
      },
    };

    const res = await customManager.downloadAndSaveImage(sessionId, mockRawMsg);

    expect(mockDownloadFn).toHaveBeenCalledWith(mockRawMsg);
    expect(res.base64Data).toBe(mockBuffer.toString("base64"));
    expect(res.mimeType).toBe("image/png");
    expect(res.filePath).toContain("dl-msg-1.png");
  });

  it("downloads and saves sticker message with webp mimetype", async () => {
    const sessionId = "uuid-stk-dl";
    const mockBuffer = Buffer.from("webp-sticker-bytes");
    const mockDownloadFn = vi.fn().mockResolvedValue(mockBuffer);

    const customManager = new MediaManager({
      dataDir: tmpDir,
      downloadFn: mockDownloadFn,
    });

    const mockRawMsg: any = {
      key: { id: "stk-msg-1" },
      message: {
        stickerMessage: {
          mimetype: "image/webp",
        },
      },
    };

    const res = await customManager.downloadAndSaveImage(sessionId, mockRawMsg);

    expect(mockDownloadFn).toHaveBeenCalledWith(mockRawMsg);
    expect(res.base64Data).toBe(mockBuffer.toString("base64"));
    expect(res.mimeType).toBe("image/webp");
    expect(res.filePath).toContain("stk-msg-1.webp");
  });

  it("downloads and saves documentMessage with fileName and sizeBytes", async () => {
    const sessionId = "uuid-doc-dl";
    const mockBuffer = Buffer.from("%PDF-1.4 mock pdf data");
    const mockDownloadFn = vi.fn().mockResolvedValue(mockBuffer);

    const customManager = new MediaManager({
      dataDir: tmpDir,
      downloadFn: mockDownloadFn,
    });

    const mockRawMsg: any = {
      key: { id: "doc-msg-1" },
      message: {
        documentMessage: {
          fileName: "quarterly-report.pdf",
          mimetype: "application/pdf",
        },
      },
    };

    const res = await customManager.downloadAndSaveDocument(sessionId, mockRawMsg);

    expect(mockDownloadFn).toHaveBeenCalledWith(mockRawMsg);
    expect(res.fileName).toBe("quarterly-report.pdf");
    expect(res.mimeType).toBe("application/pdf");
    expect(res.sizeBytes).toBe(mockBuffer.length);
    expect(res.filePath).toContain("doc-msg-1-quarterly-report.pdf");
  });

  it("rejects image exceeding maxBytes limit", async () => {
    const sessionId = "uuid-oversized";
    const bigBuffer = Buffer.alloc(2 * 1024 * 1024); // 2MB > 1MB limit

    await expect(
      manager.saveMedia(sessionId, "big-msg", bigBuffer, "image/jpeg")
    ).rejects.toThrow(/exceeds maximum allowed size/);
  });

  it("downloads and extracts video keyframes via injected extractor and rejects oversized videos early", async () => {
    const mockDownloadFn = vi.fn().mockResolvedValue(Buffer.from("fake-mp4-data"));
    const customManager = new MediaManager({
      dataDir: tmpDir,
      maxVideoBytes: 500,
      downloadFn: mockDownloadFn,
      extractVideoFramesFn: async (_videoPath, outDir, maxFrames) => {
        await fs.mkdir(outDir, { recursive: true });
        const f1 = path.join(outDir, "frame-01.jpg");
        const f2 = path.join(outDir, "frame-02.jpg");
        await fs.writeFile(f1, "jpeg-frame-1");
        await fs.writeFile(f2, "jpeg-frame-2");
        return [f1, f2].slice(0, maxFrames);
      },
    });

    // Oversized declared fileLength rejects before downloading
    await expect(
      customManager.downloadAndProcessVideo("uuid-vid", {
        key: { id: "vid-big" },
        message: { videoMessage: { mimetype: "video/mp4", fileLength: 1000 as any } },
      } as any)
    ).rejects.toThrow(/exceeds maximum allowed size/);
    expect(mockDownloadFn).not.toHaveBeenCalled();

    const saved = await customManager.downloadAndProcessVideo("uuid-vid", {
      key: { id: "vid-ok" },
      message: { videoMessage: { mimetype: "video/mp4", seconds: 6, fileLength: 13 as any } },
    } as any);

    expect(saved.fileName).toBe("vid-ok.mp4");
    expect(saved.durationSeconds).toBe(6);
    expect(saved.frames).toHaveLength(2);
    expect(saved.frames[0].base64Data).toBe(Buffer.from("jpeg-frame-1").toString("base64"));

    // Frame extraction failure falls back cleanly to 0 frames
    const failingFrameManager = new MediaManager({
      dataDir: tmpDir,
      maxVideoBytes: 500,
      downloadFn: vi.fn().mockResolvedValue(Buffer.from("fake-mp4-2")),
      extractVideoFramesFn: async () => {
        throw new Error("ffmpeg missing");
      },
    });
    const savedNoFrames = await failingFrameManager.downloadAndProcessVideo("uuid-vid", {
      key: { id: "vid-nof" },
      message: { videoMessage: { mimetype: "video/mp4" } },
    } as any);
    expect(savedNoFrames.frames).toEqual([]);
  });

  it("downloads and saves audio messages, resolves extensions, and enforces maxAudioBytes", async () => {
    const mockDownloadFn = vi.fn().mockResolvedValue(Buffer.from("OggS-fake-opus-audio"));
    const customManager = new MediaManager({
      dataDir: tmpDir,
      maxAudioBytes: 500,
      downloadFn: mockDownloadFn,
    });

    await expect(
      customManager.downloadAndSaveAudio("uuid-aud", {
        key: { id: "aud-big" },
        message: { audioMessage: { mimetype: "audio/ogg; codecs=opus", fileLength: 1000 as any } },
      } as any)
    ).rejects.toThrow(/exceeds maximum allowed size/);
    expect(mockDownloadFn).not.toHaveBeenCalled();

    const saved = await customManager.downloadAndSaveAudio("uuid-aud", {
      key: { id: "aud-ok" },
      message: {
        audioMessage: {
          mimetype: "audio/ogg; codecs=opus",
          seconds: 9,
          ptt: true,
          fileLength: 20 as any,
        },
      },
    } as any);

    expect(saved.fileName).toBe("aud-ok.ogg");
    expect(saved.durationSeconds).toBe(9);
    expect(saved.isPtt).toBe(true);
    expect(saved.sizeBytes).toBe(20);
    expect(await fs.readFile(saved.filePath)).toEqual(Buffer.from("OggS-fake-opus-audio"));
  });
});
