---
name: network-and-diagnostics
description: Troubleshoot DNS, WHOIS, routing, ports, HTTP endpoints, and container load using dig, nslookup, whois, nc (netcat-openbsd), mtr, traceroute, nmap, http (HTTPie), curl, wget, aria2c, and htop. Use when diagnosing connectivity, SSL/HTTP headers, DNS records, or authorized host/port checks. Never scan unauthorized third-party hosts with nmap.
---

# Network, DNS & System Diagnostics

## DNS, WHOIS & Connectivity
- **DNS records & propagation:** `dig +short example.com A`, `dig TXT example.com`, `nslookup example.com` (`dnsutils`).
- **Domain/IP ownership:** `whois example.com`.
- **TCP/UDP port checks & latency path:**
  - `nc -zv host 443` (`netcat-openbsd`) for fast port reachability.
  - `mtr -r -c 5 host` or `traceroute host` for hop-by-hop latency/packet-loss reports.
- **HTTP & downloads:** `http GET https://api.example.com/health` (`httpie`), `curl -fsSIL <url>`, `wget`, or `aria2c -x4 <url>`.

## Port & Service Inspection Guardrail
- `nmap` is available for inspecting open ports on localhost, local containers, or hosts explicitly owned/authorized by the user. Never run active scans against unauthorized external targets.
- For system CPU/memory inspection inside a turn, run non-interactive `ps aux --sort=-%mem | head` or `free -h` (`htop` is best left for interactive `tmux` sessions).
