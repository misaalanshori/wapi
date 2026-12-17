# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Fetch ASR model weights (cached independently from app source code)
# ==============================================================================
FROM python:3.12-slim AS asr-model-fetcher

ARG ENABLE_ASR=true
ARG ASR_MODEL_REPO="deepdml/faster-whisper-large-v3-turbo-ct2"
ARG ASR_MODEL_REV="4df90f75321148c3a29a9e2351b7ddf8f5b115a8"

RUN mkdir -p /models/whisper-large-v3-turbo-ct2
RUN --mount=type=secret,id=hf_token,required=false \
    if [ "$ENABLE_ASR" = "true" ]; then \
      pip install --no-cache-dir "huggingface-hub>=0.24,<1.0" && \
      HF_TOKEN="$(cat /run/secrets/hf_token 2>/dev/null || true)" \
      ASR_MODEL_REPO="${ASR_MODEL_REPO}" \
      ASR_MODEL_REV="${ASR_MODEL_REV}" \
      python3 -c "import os; from huggingface_hub import snapshot_download; \
      snapshot_download( \
          repo_id=os.environ['ASR_MODEL_REPO'], \
          revision=os.environ['ASR_MODEL_REV'], \
          local_dir='/models/whisper-large-v3-turbo-ct2' \
      )"; \
    fi

# ==============================================================================
# Stage 2: TypeScript builder
# ==============================================================================
FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts=false
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN npm run build

# ==============================================================================
# Stage 3: Runtime container (Debian bookworm glibc)
# ==============================================================================
FROM node:24-bookworm-slim
ARG ENABLE_ASR=true
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV NODE_PATH=/usr/local/lib/node_modules

# 1. System APT packages
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       bash ca-certificates git python3 python3-pip python3-venv make g++ \
       tmux ffmpeg imagemagick tesseract-ocr tesseract-ocr-ind python3-pil libimage-exiftool-perl \
       qrencode zbar-tools graphviz fonts-dejavu-core fonts-noto-color-emoji \
       jq yq ripgrep fd-find fzf sqlite3 unzip zip p7zip-full pandoc poppler-utils qpdf \
       dnsutils whois nmap netcat-openbsd mtr-tiny traceroute httpie wget curl aria2 lynx w3m \
       tree file bc xxd bsdextrautils rsync zstd brotli htop espeak-ng sox \
  && ln -sf $(which fdfind) /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/*

# 2. Python automation and research packages
RUN pip3 install --no-cache-dir --break-system-packages \
       playwright "requests>=2.32.0" httpx beautifulsoup4 lxml lxml_html_clean trafilatura pandas openpyxl matplotlib pillow pytesseract pyyaml rich tqdm selenium \
       edge-tts yt-dlp pdfplumber pymupdf python-docx python-pptx icalendar dateparser duckdb

# 3. Playwright Chromium browser & OS dependencies
RUN python3 -m playwright install --with-deps chromium \
  && chmod -R 777 /ms-playwright

# 4. Global Node packages & Node Playwright Chromium
RUN npm install -g --force playwright ws axios cheerio \
  && playwright install --with-deps chromium \
  && chmod -R 777 /ms-playwright

WORKDIR /app
# 5. Optional offline Whisper ASR dependencies & pre-baked model weights (cached before app code)
RUN if [ "$ENABLE_ASR" = "true" ]; then \
      pip3 install --no-cache-dir --break-system-packages "faster-whisper>=1.1.0,<2.0"; \
    fi
COPY --from=asr-model-fetcher /models/whisper-large-v3-turbo-ct2 /opt/models/whisper-large-v3-turbo-ct2

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts=false
COPY --from=builder /app/dist/ ./dist/
COPY pi-agent-home/ ./pi-agent-home/
COPY scripts/wapi-hook scripts/wapi-render scripts/wapi-tts scripts/wapi-transcript scripts/wapi-asr /usr/local/bin/
COPY scripts/wapi-asr-worker.py /app/scripts/wapi-asr-worker.py
RUN sed -i 's/\r$//' /usr/local/bin/wapi-hook /usr/local/bin/wapi-render /usr/local/bin/wapi-tts /usr/local/bin/wapi-transcript /usr/local/bin/wapi-asr /app/scripts/wapi-asr-worker.py \
  && chmod +x /usr/local/bin/wapi-hook /usr/local/bin/wapi-render /usr/local/bin/wapi-tts /usr/local/bin/wapi-transcript /usr/local/bin/wapi-asr /app/scripts/wapi-asr-worker.py \
  && if [ "$ENABLE_ASR" != "true" ]; then \
       rm -rf /opt/models/whisper-large-v3-turbo-ct2 /usr/local/bin/wapi-asr /app/scripts/wapi-asr-worker.py /app/pi-agent-home/skills/audio-transcription; \
     fi

ENV HF_HUB_OFFLINE=1 \
    ASR_ENABLED=${ENABLE_ASR} \
    ASR_MODEL_PATH=/opt/models/whisper-large-v3-turbo-ct2 \
    ASR_COMPUTE_TYPE=int8 \
    ASR_CPU_THREADS=6

ENTRYPOINT ["node", "dist/index.js"]
