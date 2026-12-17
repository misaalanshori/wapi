FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts=false
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN npm run build

FROM node:24-bookworm-slim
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
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts=false
COPY --from=builder /app/dist/ ./dist/
COPY pi-agent-home/ ./pi-agent-home/
COPY scripts/wapi-hook scripts/wapi-render scripts/wapi-tts scripts/wapi-transcript /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/wapi-hook /usr/local/bin/wapi-render /usr/local/bin/wapi-tts /usr/local/bin/wapi-transcript \
  && chmod +x /usr/local/bin/wapi-hook /usr/local/bin/wapi-render /usr/local/bin/wapi-tts /usr/local/bin/wapi-transcript

ENTRYPOINT ["node", "dist/index.js"]
