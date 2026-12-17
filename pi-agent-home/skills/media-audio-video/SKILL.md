---
name: media-audio-video
description: Process audio, speech/TTS, video/YouTube transcripts, images, OCR, EXIF metadata, QR codes, and barcodes using wapi-tts, edge-tts, espeak-ng, wapi-transcript, yt-dlp, ffmpeg, ffprobe, sox, ImageMagick (convert/identify), Pillow, tesseract-ocr (English and Indonesian), pytesseract, exiftool, qrencode, and zbarimg. Use for generating voice notes, summarizing video links, scanning/creating QR codes, OCR on images, or converting media.
---

# Media, Speech, OCR, Video & QR Toolkit

## Speech Synthesis & True WhatsApp Voice Notes
- **Generate natural speech (`wapi-tts`):** Uses Microsoft neural voices via `edge-tts` with automatic offline `espeak-ng` fallback:
  ```bash
  wapi-tts "Your meeting starts in 15 minutes." note.mp3 --lang en
  wapi-tts "Halo! Laporan harian sudah siap." note.mp3 --lang id
  ```
- **Send as native playable WhatsApp waveform voice note:** Call `send_file({ filePath: "note.mp3", voiceNote: true })` (transcodes to Opus OGG PTT automatically). `sox` is also available for audio trimming/normalization.

## YouTube / Video Summaries & Media Processing
- **Fetch & clean subtitles/transcripts (`wapi-transcript`):** Pulls manual or auto-captions via `yt-dlp` and deduplicates rolling timestamps:
  ```bash
  wapi-transcript "https://youtu.be/..." --lang en,id --max-chars 12000
  wapi-transcript "https://youtu.be/..." --info
  ```
- **`ffmpeg` / `ffprobe` / `yt-dlp`:** Clip, compress, extract audio/frames, inspect streams, or download media. Detach long encodes/downloads with `hook` + `wapi-hook run`.

## Images, OCR, EXIF & QR/Barcodes
- **OCR text extraction:** `tesseract image.png stdout -l ind+eng` (both English and Indonesian packs installed) or Python `pytesseract`.
- **QR & barcodes:** Scan from forwarded photos (`zbarimg --quiet --raw photo.jpg`) and generate crisp QR codes (`qrencode -o qr.png -s 8 "https://..."`) to send via `send_file`.
- **Image edits & inspection:** `imagemagick` (`convert`, `identify`), Python `Pillow` (`PIL`), and `exiftool photo.jpg` (camera/GPS EXIF inspection or stripping).
