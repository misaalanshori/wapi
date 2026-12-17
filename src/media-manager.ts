import fs from "fs/promises";
import path from "path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { downloadMediaMessage, type proto } from "@whiskeysockets/baileys";
import { unwrapMessageContent } from "./message-extractor.js";

const execFileAsync = promisify(execFile);

export interface VideoFrameResult {
  filePath: string;
  base64Data: string;
  mimeType: string;
}

export interface SavedVideoResult {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds?: number;
  frames: VideoFrameResult[];
}

export interface SavedMediaResult {
  filePath: string;
  base64Data: string;
  mimeType: string;
  fileName: string;
}

export interface SavedDocumentResult {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface SavedAudio {
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds?: number;
  isPtt?: boolean;
}

export interface MediaManagerOptions {
  dataDir: string;
  maxMediaPerSession?: number;
  maxBytes?: number;
  maxVideoBytes?: number;
  maxAudioBytes?: number;
  downloadFn?: (rawMessage: proto.IWebMessageInfo) => Promise<Buffer>;
  extractVideoFramesFn?: (videoPath: string, outDir: string, maxFrames: number) => Promise<string[]>;
}

/**
 * Extracts up to `maxFrames` representative JPEG frames from a local video file using ffmpeg.
 * Returns `[]` gracefully if ffmpeg is unavailable or fails.
 */
export async function extractVideoFramesWithFfmpeg(
  videoPath: string,
  outDir: string,
  maxFrames: number
): Promise<string[]> {
  try {
    await fs.mkdir(outDir, { recursive: true });
    let durationSec = 0;
    try {
      const { stdout } = await execFileAsync(
        "ffprobe",
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", videoPath],
        { timeout: 10_000 }
      );
      const parsed = parseFloat(stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        durationSec = parsed;
      }
    } catch {
      // fall back to default sampling rate
    }

    const fpsFilter =
      durationSec > 1 && maxFrames > 1
        ? `fps=${(maxFrames / durationSec).toFixed(4)},scale='min(1024,iw)':-2`
        : `fps=1,scale='min(1024,iw)':-2`;

    const pattern = path.join(outDir, "frame-%02d.jpg");
    await execFileAsync(
      "ffmpeg",
      ["-y", "-i", videoPath, "-vf", fpsFilter, "-q:v", "4", "-frames:v", String(maxFrames), pattern],
      { timeout: 30_000 }
    );

    const files = (await fs.readdir(outDir))
      .filter((f) => /^frame-\d+\.jpg$/i.test(f))
      .sort()
      .slice(0, maxFrames);
    if (files.length === 0) {
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
    return files.map((f) => path.join(outDir, f));
  } catch {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    return [];
  }
}

export class MediaManager {
  private readonly dataDir: string;
  private readonly maxMediaPerSession: number;
  private readonly maxBytes: number;
  private readonly maxVideoBytes: number;
  private readonly maxAudioBytes: number;
  private readonly downloadFn?: (rawMessage: proto.IWebMessageInfo) => Promise<Buffer>;
  private readonly extractVideoFramesFn: (
    videoPath: string,
    outDir: string,
    maxFrames: number
  ) => Promise<string[]>;

  constructor(options: MediaManagerOptions) {
    this.dataDir = options.dataDir;
    this.maxMediaPerSession = options.maxMediaPerSession ?? 50;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024; // 10MB default
    this.maxVideoBytes = options.maxVideoBytes ?? 15 * 1024 * 1024;
    this.maxAudioBytes = options.maxAudioBytes ?? 25 * 1024 * 1024; // 15MB default
    this.downloadFn = options.downloadFn;
    this.extractVideoFramesFn = options.extractVideoFramesFn ?? extractVideoFramesWithFfmpeg;
  }

  getMediaDir(sessionId: string): string {
    return path.join(this.dataDir, "sessions", sessionId, "media");
  }

  private mimeToExtension(mimeType: string): string {
    const base = mimeType.toLowerCase().split(";")[0]?.trim();
    switch (base) {
      case "image/jpeg":
      case "image/jpg":
        return ".jpg";
      case "image/png":
        return ".png";
      case "image/webp":
        return ".webp";
      case "image/gif":
        return ".gif";
      case "audio/ogg":
      case "audio/ogg; codecs=opus":
        return ".ogg";
      case "audio/opus":
        return ".opus";
      case "audio/mp4":
      case "audio/m4a":
      case "audio/x-m4a":
        return ".m4a";
      case "audio/mpeg":
      case "audio/mp3":
        return ".mp3";
      case "audio/wav":
      case "audio/x-wav":
      case "audio/wave":
        return ".wav";
      case "audio/webm":
        return ".webm";
      case "audio/flac":
        return ".flac";
      case "audio/aac":
        return ".aac";
      case "audio/amr":
        return ".amr";
      default: {
        const base = mimeType.split(";")[0]?.trim().toLowerCase();
        if (base === "audio/ogg") return ".ogg";
        if (base === "audio/webm") return ".webm";
        if (base === "audio/mp4") return ".m4a";
        return ".bin";
      }
    }
  }

  async saveMedia(
    sessionId: string,
    messageId: string,
    buffer: Buffer,
    mimeType: string
  ): Promise<SavedMediaResult> {
    if (buffer.length > this.maxBytes) {
      throw new Error(
        `Media buffer size (${buffer.length} bytes) exceeds maximum allowed size (${this.maxBytes} bytes)`
      );
    }

    const mediaDir = this.getMediaDir(sessionId);
    await fs.mkdir(mediaDir, { recursive: true });

    const ext = this.mimeToExtension(mimeType);
    const safeId = messageId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const fileName = `${safeId}${ext}`;
    const filePath = path.join(mediaDir, fileName);

    await fs.writeFile(filePath, buffer);
    await this.pruneMedia(sessionId);

    return {
      filePath,
      base64Data: buffer.toString("base64"),
      mimeType,
      fileName,
    };
  }

  async downloadAndSaveImage(
    sessionId: string,
    rawMessage: proto.IWebMessageInfo,
    sock?: any
  ): Promise<SavedMediaResult> {
    const msgId = rawMessage.key?.id || `img-${Date.now()}`;
    const unwrapped = unwrapMessageContent(rawMessage.message);
    const mimeType =
      unwrapped?.imageMessage?.mimetype ||
      unwrapped?.stickerMessage?.mimetype ||
      "image/jpeg";

    let buffer: Buffer;
    if (this.downloadFn) {
      buffer = await this.downloadFn(rawMessage);
    } else {
      buffer = await downloadMediaMessage(
        rawMessage as any,
        "buffer",
        {},
        {
          logger: undefined as any,
          reuploadRequest: sock?.updateMediaMessage,
        }
      );
    }

    return this.saveMedia(sessionId, msgId, buffer, mimeType);
  }

  async downloadAndSaveDocument(
    sessionId: string,
    rawMessage: proto.IWebMessageInfo,
    sock?: any
  ): Promise<SavedDocumentResult> {
    const unwrapped = unwrapMessageContent(rawMessage.message);
    const doc = unwrapped?.documentMessage;
    const rawFileName = doc?.fileName?.trim() || "document.bin";
    const mimeType = doc?.mimetype || "application/octet-stream";
    const msgId = rawMessage.key?.id || `doc-${Date.now()}`;

    let buffer: Buffer;
    if (this.downloadFn) {
      buffer = await this.downloadFn(rawMessage);
    } else {
      buffer = await downloadMediaMessage(
        rawMessage as any,
        "buffer",
        {},
        {
          logger: undefined as any,
          reuploadRequest: sock?.updateMediaMessage,
        }
      );
    }

    if (buffer.length > this.maxBytes) {
      throw new Error(`Document exceeds maximum allowed size of ${this.maxBytes} bytes`);
    }

    const mediaDir = this.getMediaDir(sessionId);
    await fs.mkdir(mediaDir, { recursive: true });

    const safeBaseName = path.basename(rawFileName).replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `${msgId}-${safeBaseName}`;
    const targetPath = path.join(mediaDir, fileName);

    await fs.writeFile(targetPath, buffer);
    await this.pruneMedia(sessionId);

    return {
      filePath: targetPath,
      fileName: safeBaseName,
      mimeType,
      sizeBytes: buffer.length,
    };
  }

  async downloadAndSaveAudio(
    sessionId: string,
    rawMessage: proto.IWebMessageInfo,
    sock?: any
  ): Promise<SavedAudio> {
    const content = unwrapMessageContent(rawMessage.message);
    const audioMsg = content?.audioMessage;
    if (!audioMsg) {
      throw new Error("No audioMessage found in raw message");
    }

    const declaredLength =
      typeof audioMsg.fileLength === "number"
        ? audioMsg.fileLength
        : typeof audioMsg.fileLength === "string"
        ? Number.parseInt(audioMsg.fileLength, 10)
        : typeof (audioMsg.fileLength as any)?.toNumber === "function"
        ? (audioMsg.fileLength as any).toNumber()
        : undefined;

    if (declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength > this.maxAudioBytes) {
      throw new Error(
        `Audio size (${declaredLength} bytes) exceeds maximum allowed size (${this.maxAudioBytes} bytes)`
      );
    }

    const buffer = this.downloadFn
      ? await this.downloadFn(rawMessage)
      : await downloadMediaMessage(
          rawMessage as any,
          "buffer",
          {},
          sock ? { logger: undefined as any, reuploadRequest: sock.updateMediaMessage } : undefined
        );

    if (buffer.length > this.maxAudioBytes) {
      throw new Error(
        `Audio size (${buffer.length} bytes) exceeds maximum allowed size (${this.maxAudioBytes} bytes)`
      );
    }

    const mimeType = audioMsg.mimetype || "audio/ogg";
    const ext = this.mimeToExtension(mimeType);
    const messageId = rawMessage.key?.id || `audio-${Date.now()}`;
    const safeMsgId = messageId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `${safeMsgId}${ext}`;
    const mediaDir = path.join(this.dataDir, "sessions", sessionId, "media");
    await fs.mkdir(mediaDir, { recursive: true });
    const filePath = path.join(mediaDir, fileName);
    await fs.writeFile(filePath, buffer);
    await this.pruneMedia(sessionId);

    return {
      filePath,
      fileName,
      mimeType,
      sizeBytes: buffer.length,
      durationSeconds: typeof audioMsg.seconds === "number" ? audioMsg.seconds : undefined,
      isPtt: Boolean(audioMsg.ptt),
    };
  }

  async downloadAndProcessVideo(
    sessionId: string,
    rawMessage: proto.IWebMessageInfo,
    sock?: any,
    maxFrames = 4
  ): Promise<SavedVideoResult> {
    const unwrapped = unwrapMessageContent(rawMessage.message);
    const vid = unwrapped?.videoMessage;
    const declaredSize = vid?.fileLength ? Number(vid.fileLength) : 0;
    if (Number.isFinite(declaredSize) && declaredSize > this.maxVideoBytes) {
      throw new Error(
        `Video size (${declaredSize} bytes) exceeds maximum allowed size (${this.maxVideoBytes} bytes)`
      );
    }

    const mimeType = vid?.mimetype || "video/mp4";
    const durationSeconds = vid?.seconds ?? undefined;
    const msgId = rawMessage.key?.id || `vid-${Date.now()}`;

    let buffer: Buffer;
    if (this.downloadFn) {
      buffer = await this.downloadFn(rawMessage);
    } else {
      buffer = await downloadMediaMessage(
        rawMessage as any,
        "buffer",
        {},
        {
          logger: undefined as any,
          reuploadRequest: sock?.updateMediaMessage,
        }
      );
    }

    if (buffer.length > this.maxVideoBytes) {
      throw new Error(
        `Video size (${buffer.length} bytes) exceeds maximum allowed size (${this.maxVideoBytes} bytes)`
      );
    }

    const mediaDir = this.getMediaDir(sessionId);
    await fs.mkdir(mediaDir, { recursive: true });

    const safeId = msgId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const fileName = `${safeId}.mp4`;
    const filePath = path.join(mediaDir, fileName);
    await fs.writeFile(filePath, buffer);
    await this.pruneMedia(sessionId);

    const framesDir = path.join(mediaDir, `${safeId}-frames`);
    const framePaths = await this.extractVideoFramesFn(filePath, framesDir, maxFrames).catch(() => []);
    const frames: VideoFrameResult[] = [];
    for (const fp of framePaths.slice(0, maxFrames)) {
      try {
        const frameBuf = await fs.readFile(fp);
        frames.push({
          filePath: fp,
          base64Data: frameBuf.toString("base64"),
          mimeType: "image/jpeg",
        });
      } catch {
        // skip unreadable frame
      }
    }

    return {
      filePath,
      fileName,
      mimeType,
      sizeBytes: buffer.length,
      durationSeconds,
      frames,
    };
  }

  private async pruneMedia(sessionId: string): Promise<void> {
    const mediaDir = this.getMediaDir(sessionId);
    try {
      const entries = await fs.readdir(mediaDir);
      const mediaFiles: { name: string; mtime: number }[] = [];
      const frameDirs: string[] = [];

      for (const entry of entries) {
        const entryPath = path.join(mediaDir, entry);
        const stat = await fs.stat(entryPath).catch(() => null);
        if (!stat) continue;
        if (stat.isFile()) {
          mediaFiles.push({ name: entry, mtime: stat.mtimeMs });
        } else if (stat.isDirectory() && entry.endsWith("-frames")) {
          frameDirs.push(entry);
        }
      }

      // Sort newest first
      mediaFiles.sort((a, b) => b.mtime - a.mtime);

      const keptFiles = mediaFiles.slice(0, this.maxMediaPerSession);
      const toDelete = mediaFiles.slice(this.maxMediaPerSession);

      for (const f of toDelete) {
        await fs.unlink(path.join(mediaDir, f.name)).catch(() => {});
        const stem = path.parse(f.name).name;
        await fs.rm(path.join(mediaDir, `${stem}-frames`), { recursive: true, force: true }).catch(() => {});
      }

      const survivingStems = new Set(keptFiles.map((f) => path.parse(f.name).name));
      for (const dirName of frameDirs) {
        const stem = dirName.slice(0, -"-frames".length);
        if (!survivingStems.has(stem)) {
          await fs.rm(path.join(mediaDir, dirName), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {
      // non-fatal prune error
    }
  }
}
