---
name: audio-transcription
description: Transcribe spoken audio or video files (voice notes, recordings, meetings, podcasts in .ogg, .opus, .m4a, .mp3, .wav, .flac, .webm, .mp4) offline on CPU via `wapi-asr` powered by Whisper large-v3-turbo.
---

# Offline Audio & Video Transcription (`wapi-asr`)

Use `wapi-asr` to transcribe any local audio or video file completely offline on CPU.

## Automatic vs. Manual Transcription

- **WhatsApp voice notes & quoted audio:** Incoming voice notes (`.ogg`/`.opus`) and quoted audio replies are automatically transcribed by WAPI before reaching you — you already receive the transcript text and saved file path directly in the user message.
- **Independent / batch transcription:** Whenever you download audio/video (e.g., via `yt-dlp`), inspect a saved recording, receive an audio document attachment, or want timestamped/re-decoded transcripts, invoke `wapi-asr` via bash.

## Usage

```bash
# Auto-detect language (~99 languages supported) and print plain text
wapi-asr /path/to/recording.ogg

# Explicit language hint (recommended for Indonesian or mixed Indonesian+English tech talk)
wapi-asr /path/to/voice.m4a --lang id

# Include [MM:SS --> MM:SS] segment timestamps
wapi-asr /path/to/meeting.mp4 --timestamps

# Prompt hint for domain jargon, proper names, or acronyms, saved to file
wapi-asr /path/to/talk.mp3 --lang en --prompt "Baileys, CTranslate2, PostgreSQL" --out transcript.txt

# Structured JSON output (text, language, languageProbability, durationSeconds, segments)
wapi-asr /path/to/clip.wav --json
```

## Notes & Constraints

- **Shared memory:** By default `wapi-asr` calls WAPI's local loopback ASR daemon (`127.0.0.1:${ASR_PORT:-18791}`) so it reuses the single resident Whisper model without allocating extra ~2 GB RAM. Pass `--direct` only when running standalone outside WAPI.
- **Code-switching (`id` + `en`):** For casual Indonesian speech mixed with English technical terms, `--lang id` usually preserves English terms better than `--lang auto`.
- **Transcription only:** Whisper `large-v3-turbo` performs speech-to-text in the spoken language (`task="transcribe"`); translate the resulting text yourself afterward if the user wants another language.
- **Video containers:** PyAV inside `faster-whisper` decodes `.mp4`, `.webm`, `.mkv`, and standard audio formats directly without needing extra extraction steps.
