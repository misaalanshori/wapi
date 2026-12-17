---
name: documents-and-office
description: Read, convert, merge, extract tables, and generate PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), Markdown, HTML, and Calendar invite (.ics) documents using pdfplumber, PyMuPDF (fitz), poppler-utils (pdftotext/pdftoppm/pdfinfo), qpdf, python-docx, python-pptx, openpyxl, pandoc, wapi-render, icalendar, and dateparser. Use whenever inspecting received attachments or generating polished office/PDF/calendar files to send via send_file.
---

# Documents, PDFs, Office Files & Calendar Invites

## PDF Inspection, Tables & Manipulation
- **Tables & bank statements / invoices:** Use Python **`pdfplumber`** (`.extract_tables()` / `.extract_text()`) — much cleaner than raw `pdftotext` on multi-column layouts.
- **Page count, fast text, images & page PNG rendering:** Use **`pymupdf` (`import fitz`)** or `poppler-utils` (`pdfinfo`, `pdftotext`, `pdftoppm -png -r 150 in.pdf page`). If a PDF is scanned/image-only, render pages via `pdftoppm` and inspect with Tesseract OCR (`media-audio-video` skill) or vision.
- **Split, merge, decrypt, or compress PDFs:** Use **`qpdf`** (e.g. `qpdf --empty --pages a.pdf b.pdf -- merged.pdf`, `qpdf in.pdf --pages . 1-3 -- slice.pdf`).

## Office Documents & Format Conversion
- **Word (`.docx`):** `python-docx` (`docx.Document`) for reading/building styled reports, or `pandoc` (`pandoc report.md -o report.docx`).
- **PowerPoint (`.pptx`):** `python-pptx` (`pptx.Presentation`) for inspecting slide text or generating slide decks.
- **Spreadsheets (`.xlsx`):** `openpyxl` or `pandas` (`data-and-diagrams` skill).
- **Universal markup conversion:** `pandoc` converts between Markdown, HTML, `.docx`, `.epub`, LaTeX, etc.
- **Polished PDF reports / receipts / cards from HTML+CSS:** Generate HTML (with emojis — DejaVu & Noto Color Emoji fonts are installed) and render cleanly with **`wapi-render in.html out.pdf`**.

## Calendar Invites (`.ics`) & Fuzzy Dates
- Use Python **`dateparser`** (`dateparser.parse("next Friday 2pm")`) for natural-language dates, and **`icalendar`** (`Calendar`, `Event`) to build valid `.ics` invite files that users can tap directly inside WhatsApp after `send_file`.
