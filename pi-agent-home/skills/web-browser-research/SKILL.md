---
name: web-browser-research
description: Scrape, fetch, automate browsers, interact with JS-rendered websites, and capture screenshots or PDFs using Playwright (Python/Node + Chromium), Selenium, Trafilatura, BeautifulSoup4, lxml, Cheerio, httpx, requests, axios, ws, curl, wget, HTTPie, aria2c, lynx, w3m, or wapi-render. Use whenever retrieving web content, filling web forms, testing web pages, or rendering HTML/URLs to PNG/PDF.
---

# Web, Scraping & Browser Automation Toolkit

Pick the lightest tool that gets reliable results:

## 1. Static HTTP, APIs & Article Extraction (Fastest)
- **Readable article text extraction:** `trafilatura` (`trafilatura.fetch_url` + `trafilatura.extract`) strips boilerplate nav/ads cleanly.
- **Python HTTP & parsing:** `httpx`, `requests`, `beautifulsoup4` (`bs4`), `lxml` (with `lxml_html_clean`).
- **Node HTTP, HTML & WebSockets:** `axios`, `cheerio`, `ws` (preinstalled globally under `NODE_PATH=/usr/local/lib/node_modules`).
- **CLI HTTP & downloads:** `curl`, `http` (`httpie` for clean REST inspection), `wget`, `aria2c` (fast parallel/resumable downloads), `lynx` / `w3m` (quick terminal text rendering of web pages).

## 2. JavaScript-Rendered Sites & Browser Automation
- **Playwright Chromium** (`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`) is preinstalled for both **Python** (`from playwright.sync_api import sync_playwright`) and **Node** (`import { chromium } from "playwright"` or `require("playwright")`). Always pass `args=["--no-sandbox"]` when running as container root.
- **Selenium** is also available in Python when a script specifically needs WebDriver.

## 3. One-Line HTML / URL Rendering (`wapi-render`)
Turn any live URL, local `.html` file, or stdin HTML (`-`) straight into a PDF or screenshot (Unicode & Emoji fonts preinstalled):
```bash
wapi-render report.html report.pdf
wapi-render https://example.com preview.png --full-page --width 1440
```
Then send the output back to chat with `send_file`.

## Guardrail for Slow Scrapes
If a crawl or Playwright workflow will take longer than ~15–20 seconds, create a `hook` (`hooks` skill) and run the script detached via `wapi-hook run <url> -- python3 scrape.py` so the chat stays responsive.
