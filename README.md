<p align="center">
  <img src="assets/icons/brandmark.png" alt="Boros Token logo" width="84" height="84" />
</p>

<h1 align="center">Boros Token</h1>

<p align="center">
  Local dashboard and macOS menu bar monitor for tracking token usage and estimated costs across AI coding agents.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-black.svg?style=flat-square" alt="MIT License" /></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Supported-2496ED.svg?style=flat-square&logo=docker&logoColor=white" alt="Docker Support" /></a>
  <a href="dashboard_server.js"><img src="https://img.shields.io/badge/Node.js-SQLite-339933.svg?style=flat-square&logo=node.js&logoColor=white" alt="Node.js" /></a>
  <a href="menubar/"><img src="https://img.shields.io/badge/macOS-BorosBar%20(14%2B)-111111.svg?style=flat-square&logo=apple&logoColor=white" alt="BorosBar macOS 14+" /></a>
</p>

<p align="center">
  <a href="#screenshots">Screenshots</a> ·
  <a href="#supported-agents">Supported Agents</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#borosbar-macos-menu-bar">BorosBar</a> ·
  <a href="#rest-api">REST API</a> ·
  <a href="#agent-wiring">Agent Wiring</a>
</p>

---

## Screenshots

### Web Dashboard (`http://localhost:4000`)

<p align="center">
  <img src="assets/screenshots/dashboard.jpg" alt="Boros Token web dashboard showing Quick Stats, token usage chart, recent requests, and model breakdown" width="100%" />
</p>

### BorosBar (Native macOS Menu Bar)

<p align="center">
  <img src="assets/screenshots/borosbar.png" alt="BorosBar macOS menu bar dropdown displaying live token counters, 5-minute sparkline, context gauge, cache read count, and daily cost" width="680" />
</p>

---

## What It Tracks

Boros Token runs locally on port `4000` with zero external telemetry. It records events into a local SQLite database (`boros.db`) via Node's built-in `node:sqlite`, pushes live updates over Server-Sent Events (`/api/stream`), and calculates estimated costs using a centralized rate table in [`pricing_registry.js`](pricing_registry.js) (including cache-read pricing).

- Input, output, and cache-read token counts per session and per day
- Estimated cost by model, agent, and time window (`Today`, `24h`, `7D`, `30D`, `60D`)
- Live token rate (`tok/s`) and 5-minute activity sparkline in BorosBar
- Context window usage percentage against the active model limit
- Provider filtering directly from the dashboard and menu bar dropdown

---

## Supported Agents

| Agent | Icon | Automatic Polling | Sender Script |
| --- | :---: | --- | --- |
| Antigravity App / Orca | <img src="assets/icons/antigravity.png" alt="Antigravity" width="22" height="22" /> | Yes (`poll_antigravity`) | [`agy_sender.py`](agy_sender.py) |
| Codex CLI & Codex Desktop | <img src="assets/icons/codex.png" alt="Codex" width="22" height="22" /> | Yes (`poll_codex`, `poll_codex_sessions`) | [`codex_sender.py`](codex_sender.py) |
| Claude Code | <img src="assets/icons/claude.png" alt="Claude Code" width="22" height="22" /> | Yes (`poll_claude`) | [`claudecode_sender.py`](claudecode_sender.py) |
| OpenCode | <img src="assets/icons/opencode.png" alt="OpenCode" width="22" height="22" /> | Yes (`poll_opencode`) | [`opencode_sender.py`](opencode_sender.py) |
| Grok CLI | <img src="assets/icons/grok.png" alt="Grok" width="22" height="22" /> | Yes (`poll_grok`) | [`grok_sender.py`](grok_sender.py) |

Model pricing entries in [`pricing_registry.js`](pricing_registry.js) cover Anthropic, Google, OpenAI, xAI, and DeepSeek models. Costs shown in the UI are estimates derived from that registry, not actual provider billing.

---

## Quick Start

### Option A: Docker (Recommended)

```bash
docker compose up -d --build
```

Open `http://localhost:4000` in your browser. Because `docker-compose.yml` uses `restart: unless-stopped`, enabling Docker Desktop auto-start on login keeps the dashboard running automatically.

### Option B: Local / Native

```bash
./boros-start.sh    # Start dashboard server
./boros-stop.sh     # Stop dashboard server
./boros-restart.sh  # Restart dashboard server
```

Open `http://localhost:4000`.

### Auto-Start on Login (macOS)

```bash
./boros-autostart-install.sh    # Install LaunchAgent and start now
./boros-autostart-uninstall.sh  # Remove LaunchAgent (server stays running)
```

This writes `~/Library/LaunchAgents/com.boros-token.plist` so `node dashboard_server.js` starts on login with `KeepAlive`.

---

## BorosBar (macOS Menu Bar)

[`menubar/`](menubar/) contains **BorosBar**, a native SwiftUI/AppKit menu bar app for macOS 14+ (no Dock icon, ad-hoc codesigned).

```bash
./menubar/scripts/build-app.sh && open menubar/build/BorosBar.app
```

Key behaviors:
- Status item shows animated directional flow arrows (`↑` input, `↓` output) smoothed with EMA.
- Dropdown displays the active agent, model, state (`IDLE`, `WORKING`, `TOOL USE`), 5-minute token-rate sparkline, context window bar, cache read count, and daily totals.
- Polls `/api/state` continuously and fetches `/api/stats/daily?days=2` only while the menu is open.
- Includes `Provider` selection (`Latest (Auto)` or a specific agent), `Update Rate`, and server controls (`Open Web Dashboard`, `Turn Server Off`, `Restart Server`).

### Reading the Numbers

| Metric | Scope | Notes |
| --- | --- | --- |
| `↑` / `↓` at the top | Current session | Cumulative tokens for the active session. For Codex Desktop and some pollers, input includes cached tokens re-sent across turns. |
| `Context` and `Cache read` | Latest turn | Snapshot of context window fill percentage and cache-read tokens on the most recent request. |
| `TODAY` list | Current UTC day | Sum of recorded daily tokens and estimated cost across sessions from SQLite. |

If your repo lives in a custom path, override the server script directory used by BorosBar:

```bash
defaults write dev.local.borosbar projectDir /absolute/path/to/boros-token
```

<details>
<summary>Legacy SwiftBar integration</summary>

If you prefer [SwiftBar](https://github.com/swiftbar/SwiftBar) instead of BorosBar:

```bash
brew install --cask swiftbar
chmod +x /path/to/boros-token/agy_swiftbar.py
ln -s /path/to/boros-token/agy_swiftbar.py ~/Library/Application\ Support/SwiftBar/Plugins/agy_swiftbar.5s.py
```

Disable the SwiftBar plugin when running BorosBar to avoid duplicate menu bar items.

</details>

---

## Agent Wiring

The background poller (`boros-agent-poller.py`) automatically reads supported agent logs. If you want to push telemetry manually from CLI hooks or wrappers, pipe JSON into the corresponding sender script:

```bash
cat payload.json | python3 agy_sender.py
cat payload.json | python3 codex_sender.py
cat payload.json | python3 claudecode_sender.py
cat payload.json | python3 opencode_sender.py
cat payload.json | python3 grok_sender.py
```

Optional shell aliases for `~/.zshrc` or `~/.bash_profile`:

```bash
alias agy-token='python3 /path/to/boros-token/agy_sender.py'
alias codex-token='python3 /path/to/boros-token/codex_sender.py'
alias claudecode-token='python3 /path/to/boros-token/claudecode_sender.py'
alias opencode-token='python3 /path/to/boros-token/opencode_sender.py'
alias grok-token='python3 /path/to/boros-token/grok_sender.py'
```

<details>
<summary>Copy-paste prompt for automatic CLI setup</summary>

```text
Integrate this agent CLI workspace with the Boros Token monitoring dashboard.

First, ask whether I prefer Docker or Local/Native mode.
- Docker: run `docker compose up -d --build`.
- Local/Native: run `./boros-restart.sh`.

Then locate the CLI hook, post-execution script, or shell wrapper for this agent and pipe its JSON token telemetry into the matching sender script:
- Antigravity / Agy: /absolute/path/to/boros-token/agy_sender.py
- Codex: /absolute/path/to/boros-token/codex_sender.py
- Claude Code: /absolute/path/to/boros-token/claudecode_sender.py
- OpenCode: /absolute/path/to/boros-token/opencode_sender.py
- Grok CLI: /absolute/path/to/boros-token/grok_sender.py

Replace /absolute/path/to/boros-token with the actual path on my machine.
```

</details>

---

## REST API

All routes are served on `http://localhost:4000` by [`dashboard_server.js`](dashboard_server.js):

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/` | Web dashboard single-page UI |
| `GET` | `/api/health` | Service status, uptime, and total event count |
| `GET` | `/api/pricing` | Model pricing catalog (rates per 1M tokens) |
| `GET` | `/api/state` | Active session snapshots and recent history |
| `GET` | `/api/stream` | Server-Sent Events (SSE) live telemetry stream |
| `GET` | `/api/history` | Historical events from SQLite (`agent`, `from`, `to`, `limit`, `offset`) |
| `GET` | `/api/stats/daily` | Daily aggregated token and cost totals (`?days=30`) |
| `GET` | `/api/stats/models` | Usage breakdown grouped by model and source |
| `POST` | `/api/metadata` | Ingest a JSON telemetry payload |

### Payload Schema

`POST /api/metadata` accepts JSON in this shape:

```json
{
  "agent": "codex",
  "source": "codex",
  "session_id": "abc-123",
  "conversation_id": "abc-123",
  "product": "codex",
  "cwd": "/path/to/project",
  "model": {
    "id": "gpt-4o",
    "display_name": "GPT-4o"
  },
  "agent_state": "working",
  "context_window": {
    "total_input_tokens": 1200,
    "total_output_tokens": 300,
    "context_window_size": 200000,
    "used_percentage": 1.4,
    "current_usage": {
      "input_tokens": 400,
      "output_tokens": 120,
      "cache_read_input_tokens": 50
    }
  }
}
```

---

## Project Layout

```text
boros-token/
├── dashboard_server.js       # HTTP server, SSE stream, REST API, inline pollers
├── db.js                     # SQLite schema and query helpers (boros.db)
├── pricing_registry.js       # Token rate catalog per 1M tokens
├── index.html                # Web dashboard UI
├── boros-agent-poller.py     # Persistent multi-agent log poller
├── *_sender.py               # Hook scripts for stdin JSON telemetry
├── menubar/                  # BorosBar native macOS SwiftUI menu bar app
├── scripts/                  # Server start/stop/restart and autostart helpers
└── assets/                   # Brandmark, agent icons, and README screenshots
```

---

## License

Released under the [MIT License](LICENSE).
