---
name: data-and-diagrams
description: Query CSV/JSON/Parquet data, crunch spreadsheets/YAML/SQLite, build charts, and render flowcharts or architecture diagrams using duckdb, pandas, openpyxl, sqlite3, jq, yq, pyyaml, bc, matplotlib, graphviz (dot), wapi-render, rich, and tqdm. Use whenever analyzing datasets, transforming structured JSON/YAML, plotting graphs, or generating visual diagrams. Do not use for private conversation memory (use sqlite_storage).
---

# Data Analysis, Structured CLI & Diagrams

## Fast Data Crunching & Structured Formats
- **Instant SQL over files (`duckdb`):** Query CSV, JSON/NDJSON, Parquet, or multiple files directly in SQL without boilerplate (`python3 -c "import duckdb; print(duckdb.sql('SELECT ... FROM \"data.csv\"'))"`).
- **Tabulation & spreadsheets:** Python **`pandas`** + **`openpyxl`** for Excel `.xlsx` workbooks and pivot/aggregations.
- **JSON, YAML & arbitrary-precision math:** **`jq`** for JSON slicing, **`yq`** and Python **`pyyaml`** for YAML, **`bc`** for exact decimal arithmetic.
- **Inspection on external `.sqlite` DBs:** Use the `sqlite3` CLI for external databases (while keeping your own private session notes inside the `sqlite_storage` tool).
- **Terminal progress/tables:** `rich` and `tqdm` for readable logs in `hook` jobs.

## Charts, Flowcharts & Visual Diagrams
- **Charts (`matplotlib`):** Plot bar, line, scatter, or heatmap charts to `.png` (DejaVu & Noto Color Emoji fonts are installed so UTF-8 labels render cleanly) and share via `send_file`.
- **Flowcharts, org charts & system diagrams (`graphviz`):** Write Graphviz DOT markup and render PNG/SVG directly:
  ```bash
  dot -Tpng diagram.dot -o diagram.png
  ```
- **HTML/CSS tables, infographics, or Mermaid cards:** Render HTML with `wapi-render card.html card.png` and deliver via `send_file`.
