#!/usr/bin/env python3
"""Persistent offline faster-whisper JSON-lines worker for WAPI AsrEngine."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="wapi-asr-worker",
        description="Offline CPU faster-whisper JSON-lines worker",
    )
    parser.add_argument(
        "--model-path",
        default=os.environ.get("ASR_MODEL_PATH", "/opt/models/whisper-large-v3-turbo-ct2"),
        help="Path to local CTranslate2 Whisper model directory",
    )
    parser.add_argument(
        "--compute-type",
        default=os.environ.get("ASR_COMPUTE_TYPE", "int8"),
        help="CTranslate2 compute type (default: int8)",
    )
    parser.add_argument(
        "--cpu-threads",
        type=int,
        default=int(os.environ.get("ASR_CPU_THREADS", "6")),
        help="CPU threads for CTranslate2 inference (default: 6)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print resolved worker configuration as JSON and exit without loading the model",
    )
    return parser.parse_args(argv)


def emit(out_stream, payload: dict) -> None:
    out_stream.write(json.dumps(payload, ensure_ascii=False) + "\n")
    out_stream.flush()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.cpu_threads < 1:
        print("Error: --cpu-threads must be >= 1", file=sys.stderr)
        return 2

    if args.dry_run:
        emit(
            sys.stdout,
            {
                "dryRun": True,
                "modelPath": args.model_path,
                "computeType": args.compute_type,
                "cpuThreads": args.cpu_threads,
                "maxConcurrency": 1,
                "offline": True,
                "task": "transcribe",
                "vadFilter": True,
                "conditionOnPreviousText": False,
            },
        )
        return 0

    # Keep protocol channel clean even if third-party libraries print notices.
    protocol_out = sys.stdout
    sys.stdout = sys.stderr

    # Force strict offline behavior so neither Hugging Face nor Silero VAD hits the network.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

    model_dir = Path(args.model_path)
    if not model_dir.is_dir():
        emit(
            protocol_out,
            {
                "type": "startup_error",
                "error": f"ASR model directory not found: {model_dir}",
            },
        )
        return 1

    try:
        from faster_whisper import WhisperModel

        model = WhisperModel(
            str(model_dir),
            device="cpu",
            compute_type=args.compute_type,
            cpu_threads=args.cpu_threads,
            num_workers=1,
            local_files_only=True,
        )
    except Exception as exc:
        emit(
            protocol_out,
            {
                "type": "startup_error",
                "error": f"Failed to initialize WhisperModel: {exc}",
            },
        )
        return 1

    emit(
        protocol_out,
        {
            "type": "ready",
            "modelPath": str(model_dir),
            "computeType": args.compute_type,
            "cpuThreads": args.cpu_threads,
        },
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        try:
            req = json.loads(line)
        except Exception as exc:
            emit(protocol_out, {"id": None, "ok": False, "error": f"Invalid JSON request: {exc}"})
            continue

        req_type = req.get("type")
        if req_type == "ping":
            emit(protocol_out, {"id": req.get("id"), "type": "pong", "ok": True})
            continue
        if req_type == "shutdown":
            emit(protocol_out, {"id": req.get("id"), "type": "shutdown", "ok": True})
            return 0

        req_id = req.get("id")
        audio_path = req.get("audioPath")
        if not isinstance(audio_path, str) or not audio_path.strip():
            emit(protocol_out, {"id": req_id, "ok": False, "error": "Missing audioPath"})
            continue

        if not Path(audio_path).is_file():
            emit(protocol_out, {"id": req_id, "ok": False, "error": f"Audio file not found: {audio_path}"})
            continue

        language = req.get("language")
        if isinstance(language, str):
            language = language.strip() or None
        else:
            language = None

        initial_prompt = req.get("initialPrompt")
        if isinstance(initial_prompt, str):
            initial_prompt = initial_prompt.strip() or None
        else:
            initial_prompt = None

        try:
            segments_iter, info = model.transcribe(
                audio_path,
                language=language,
                task="transcribe",
                beam_size=5,
                vad_filter=True,
                condition_on_previous_text=False,
                initial_prompt=initial_prompt,
            )
            materialized = [
                {
                    "start": round(float(seg.start), 3),
                    "end": round(float(seg.end), 3),
                    "text": seg.text.strip(),
                }
                for seg in segments_iter
            ]
            full_text = " ".join(seg["text"] for seg in materialized if seg["text"]).strip()
            emit(
                protocol_out,
                {
                    "id": req_id,
                    "ok": True,
                    "text": full_text,
                    "language": (getattr(info, "language", "") or ""),
                    "languageProbability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 4),
                    "durationSeconds": round(float(getattr(info, "duration", 0.0) or 0.0), 3),
                    "segments": materialized,
                },
            )
        except Exception as exc:
            emit(protocol_out, {"id": req_id, "ok": False, "error": str(exc)})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
