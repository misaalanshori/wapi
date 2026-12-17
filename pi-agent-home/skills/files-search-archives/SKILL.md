---
name: files-search-archives
description: Inspect binary files, pack or extract archives, sync directories, manage Git repos, compile native code, and use fast CLI file utilities including ripgrep (rg), fd, fzf, tree, file, xxd, column, hexdump, unzip, zip, 7z (p7zip-full), zstd, brotli, rsync, git, python3-venv, make, and g++. Use for archive handling, binary/hex inspection, bulk directory sync, or building isolated Python environments. Prefer built-in read/grep/find/ls for ordinary workspace lookups.
---

# Files, Archives, Inspection & Build Tools

Prefer built-in `read`, `grep`, `find`, and `ls` for normal file navigation. Drop into `bash` with these utilities for specialized tasks:

## Archives & Compression
- **Standard archives:** `unzip archive.zip -d out/`, `zip -r bundle.zip dir/`, `7z x archive.7z` (`p7zip-full` supports `.7z`, `.rar`, `.zip`, `.tar`).
- **Modern high-speed codecs:** `zstd` / `unzstd` and `brotli` for `.zst` and `.br` files.
- **Directory sync:** `rsync -av --delete src/ dst/` for mirrored copies and delta sync.

## Search, Inspection & Binary Diagnostics
- **Fast code/file CLI helpers:** `rg` (`ripgrep`), `fd` (symlinked from `fdfind`), non-interactive `fzf --filter`, and `tree -L 2` for visual directory snapshots.
- **File types & binary dumps:** `file unknown.bin` (magic-byte detection), `xxd`, `hexdump -C`, and `column -t` (`bsdextrautils`) for neat terminal alignment.

## Development & Isolated Environments
- **`git`:** Clone repos, inspect diffs/logs (`--depth 1` for quick repo inspection).
- **Isolated Python environments & builds:** Use `python3 -m venv .venv` when a task needs isolated temporary dependencies, plus `make` and `g++` for native builds (for anything slow, wrap in `hook` + `wapi-hook run`).
