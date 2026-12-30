<p align="center">
  <img src="docs/assets/banner.svg" alt="Boros Token: monitor token dan estimasi biaya AI coding agent secara lokal" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-34C759.svg" alt="Lisensi MIT"></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Supported-2496ED.svg?logo=docker&amp;logoColor=white" alt="Docker"></a>
  <a href="dashboard_server.js"><img src="https://img.shields.io/badge/Node.js-SQLite-339933.svg?logo=node.js&amp;logoColor=white" alt="Node.js dan SQLite"></a>
  <a href="menubar/"><img src="https://img.shields.io/badge/macOS-14%2B%20BorosBar-007AFF.svg?logo=apple&amp;logoColor=white" alt="macOS 14+ BorosBar"></a>
  <a href="https://saweria.co/januarsyah"><img src="https://img.shields.io/badge/Sponsor-Saweria-E8971E.svg?logo=coffee&amp;logoColor=white" alt="Sponsor Saweria"></a>
</p>

**Boros Token memantau pemakaian token (input, output, dan cache read) serta estimasi biaya dari berbagai AI coding agent dalam satu dashboard lokal dan aplikasi menu bar macOS.** Semua data tersimpan lokal di SQLite (`boros.db`) tanpa pengiriman telemetri ke luar.

<p align="center">
  <a href="#pemasangan"><strong>Mulai Cepat</strong></a> ·
  <a href="#tampilan">Tampilan</a> ·
  <a href="#agent-yang-didukung">Agent</a> ·
  <a href="#cara-kerja">Cara Kerja</a> ·
  <a href="#borosbar">BorosBar</a> ·
  <a href="#rest-api">REST API</a> ·
  <a href="#struktur-berkas">Struktur Berkas</a>
</p>

## Tampilan

### Web Dashboard (`http://localhost:4000`)

<p align="center">
  <img src="assets/screenshots/dashboard.jpg" alt="Tampilan web dashboard Boros Token dengan Quick Stats, grafik token, daftar request terbaru, dan tabel biaya per model" width="100%">
</p>

### BorosBar (Menu Bar macOS)

<p align="center">
  <img src="assets/screenshots/borosbar.png" alt="Pratinjau dropdown BorosBar di menu bar macOS menampilkan total token sesi, grafik 5 menit, context gauge, cache read, dan biaya hari ini" width="680">
</p>

## Yang ditampilkan

- **Ringkasan real-time per rentang waktu.** Kartu Quick Stats, total request, input/output token, dan estimasi biaya untuk jendela `Today`, `24h`, `7D`, `30D`, dan `60D`.
- **Grafik pemakaian dan tabel per model.** Visualisasi distribusi input dan output token, daftar request terbaru, serta rincian biaya per model, agent, dan proyek.
- **Widget menu bar native (`BorosBar`).** Dibangun dengan SwiftUI dan AppKit untuk macOS 14+, lengkap dengan animasi panah arah (`↑` input, `↓` output), grafik 5 menit, bar `Context`, `Cache read`, dan ringkasan `TODAY`.
- **Penyimpanan SQLite lokal.** Memakai `node:sqlite` bawaan Node.js (`boros.db`) untuk riwayat lengkap dengan query terindeks, plus siaran langsung lewat Server-Sent Events (`/api/stream`).
- **Registri tarif terpusat.** Daftar harga per 1M token di [`src/pricing_registry.js`](src/pricing_registry.js) untuk model Anthropic, Google, OpenAI, xAI, dan DeepSeek, termasuk diskon `cache_read`.

## Agent yang didukung

| Agent | Ikon | Poller otomatis | Skrip sender |
| --- | :---: | --- | --- |
| Antigravity App / Orca | <img src="assets/icons/antigravity.png" alt="Antigravity" width="22" height="22"> | `poll_antigravity` | [`senders/agy_sender.py`](senders/agy_sender.py) |
| Codex CLI dan Codex Desktop | <img src="assets/icons/codex.png" alt="Codex" width="22" height="22"> | `poll_codex`, `poll_codex_sessions` | [`senders/codex_sender.py`](senders/codex_sender.py) |
| Claude Code | <img src="assets/icons/claude.png" alt="Claude Code" width="22" height="22"> | `poll_claude` | [`senders/claudecode_sender.py`](senders/claudecode_sender.py) |
| OpenCode | <img src="assets/icons/opencode.png" alt="OpenCode" width="22" height="22"> | `poll_opencode` | [`senders/opencode_sender.py`](senders/opencode_sender.py) |
| Grok CLI | <img src="assets/icons/grok.png" alt="Grok" width="22" height="22"> | `poll_grok` | [`senders/grok_sender.py`](senders/grok_sender.py) |

Angka biaya di UI merupakan estimasi dari [`src/pricing_registry.js`](src/pricing_registry.js), bukan tagihan resmi dari provider.

## Pemasangan

### Menggunakan Docker (disarankan)

```bash
docker compose up -d --build
```

Buka `http://localhost:4000`. Karena `docker-compose.yml` memakai `restart: unless-stopped`, mengaktifkan auto-start Docker Desktop saat login akan menjaga server tetap berjalan.

### Lokal / native

```bash
./boros-start.sh    # Jalankan server dashboard
./boros-stop.sh     # Hentikan server
./boros-restart.sh  # Restart server
```

Buka `http://localhost:4000`.

### Auto-start saat login (macOS)

```bash
./boros-autostart-install.sh    # Pasang LaunchAgent dan jalankan sekarang
./boros-autostart-uninstall.sh  # Hapus LaunchAgent (server tetap berjalan)
```

Skrip ini memasang `~/Library/LaunchAgents/com.boros-token.plist` agar `node dashboard_server.js` menyala otomatis dengan `KeepAlive`.

## BorosBar

[`menubar/`](menubar/) berisi **BorosBar**, aplikasi menu bar macOS native (tanpa ikon Dock, codesign ad-hoc, macOS 14+).

```bash
./menubar/scripts/build-app.sh && open menubar/build/BorosBar.app
```

Jika folder proyek berada di lokasi kustom, arahkan BorosBar ke path tersebut:

```bash
defaults write dev.local.borosbar projectDir /absolute/path/to/boros-token
```

### Cara membaca angka di BorosBar

| Bagian | Cakupan | Penjelasan |
| --- | --- | --- |
| `↑` / `↓` di atas | Per sesi | Total kumulatif sesi aktif. Pada Codex Desktop dan sebagian poller, angka input ikut menjumlahkan token `cache_read` yang dikirim ulang di tiap turn. |
| `Context` dan `Cache read` | Turn terakhir | Persentase penuh context window dan jumlah token yang terbaca dari cache pada request terakhir. |
| Daftar `TODAY` | Hari ini (UTC) | Total token dan estimasi biaya harian dari seluruh sesi yang tercatat di database. |

<details>
<summary>Alternatif SwiftBar (lama)</summary>

Jika masih memakai [SwiftBar](https://github.com/swiftbar/SwiftBar):

```bash
brew install --cask swiftbar
chmod +x /path/to/boros-token/scripts/swiftbar/agy_swiftbar.5s.py
ln -s /path/to/boros-token/scripts/swiftbar/agy_swiftbar.5s.py ~/Library/Application\ Support/SwiftBar/Plugins/agy_swiftbar.5s.py
```

Nonaktifkan plugin SwiftBar saat menjalankan BorosBar agar tidak muncul dua ikon di menu bar.

</details>

## Cara kerja

```mermaid
flowchart LR
    A["Log Agent Lokal<br/>(Antigravity, Codex, Claude, OpenCode, Grok)"] --> B["boros-agent-poller.py<br/>& *_sender.py"]
    B -->|POST /api/metadata| C["dashboard_server.js<br/>(:4000 + SSE)"]
    C --> D["boros.db<br/>(SQLite)"]
    C --> E["Web Dashboard<br/>(public/index.html)"]
    C --> F["BorosBar<br/>(macOS Menu Bar)"]
```

| Komponen | Peran |
| --- | --- |
| [`dashboard_server.js`](dashboard_server.js) | Server HTTP, stream SSE `/api/stream`, REST API, dan poller bawaan |
| [`src/db.js`](src/db.js) | Skema SQLite dan query agregasi di `boros.db` |
| [`src/pricing_registry.js`](src/pricing_registry.js) | Tarif token input, output, dan cache read per 1M token |
| [`boros-agent-poller.py`](boros-agent-poller.py) | Poller multi-agent persisten (opsional / standalone) |
| [`senders/`](senders/) | Skrip penerima telemetri JSON via stdin dan wrapper CLI |
| [`menubar/`](menubar/) | Aplikasi SwiftUI/AppKit `BorosBar` yang mem-poll `/api/state` |

## Wiring manual lewat CLI

Selain poller otomatis, kamu bisa mengirim JSON telemetri langsung ke skrip sender lewat `stdin`:

```bash
cat payload.json | python3 senders/agy_sender.py
cat payload.json | python3 senders/codex_sender.py
cat payload.json | python3 senders/claudecode_sender.py
cat payload.json | python3 senders/opencode_sender.py
cat payload.json | python3 senders/grok_sender.py
```

Contoh alias untuk `~/.zshrc` atau `~/.bash_profile`:

```bash
alias agy-token='python3 /path/to/boros-token/senders/agy_sender.py'
alias codex-token='python3 /path/to/boros-token/senders/codex_sender.py'
alias claudecode-token='python3 /path/to/boros-token/senders/claudecode_sender.py'
alias opencode-token='python3 /path/to/boros-token/senders/opencode_sender.py'
alias grok-token='python3 /path/to/boros-token/senders/grok_sender.py'
```

<details>
<summary>Prompt setup otomatis untuk AI agent</summary>

```text
Integrasikan workspace agent CLI ini dengan dashboard monitoring Boros Token.

Tanyakan dulu apakah saya ingin mode Docker atau Local/Native:
- Docker: jalankan `docker compose up -d --build`.
- Local/Native: jalankan `./boros-restart.sh`.

Setelah itu, cari konfigurasi hook/wrapper CLI agent ini lalu teruskan output JSON token telemetry ke skrip sender yang sesuai:
- Antigravity / Agy: /absolute/path/to/boros-token/senders/agy_sender.py
- Codex: /absolute/path/to/boros-token/senders/codex_sender.py
- Claude Code: /absolute/path/to/boros-token/senders/claudecode_sender.py
- OpenCode: /absolute/path/to/boros-token/senders/opencode_sender.py
- Grok CLI: /absolute/path/to/boros-token/senders/grok_sender.py

Ganti /absolute/path/to/boros-token dengan path proyek di mesin saya.
```

</details>

## REST API

Semua endpoint berjalan di `http://localhost:4000`:

| Method | Endpoint | Keterangan |
| --- | --- | --- |
| `GET` | `/` | Antarmuka web dashboard |
| `GET` | `/api/health` | Status server, uptime, dan total event |
| `GET` | `/api/pricing` | Katalog tarif model per 1M token |
| `GET` | `/api/state` | Snapshot sesi aktif dan riwayat terbaru |
| `GET` | `/api/stream` | Stream Server-Sent Events (SSE) real-time |
| `GET` | `/api/history` | Riwayat event dari SQLite (`agent`, `from`, `to`, `limit`, `offset`) |
| `GET` | `/api/stats/daily` | Agregasi token dan biaya harian (`?days=30`) |
| `GET` | `/api/stats/models` | Ringkasan pemakaian per model dan sumber |
| `POST` | `/api/metadata` | Menerima payload telemetri JSON |

### Format payload

Contoh JSON yang diterima `POST /api/metadata`:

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

## Tanya jawab

- **Mengapa angka `↑` di atas BorosBar jauh lebih besar daripada angka di `TODAY`?**
  Angka atas adalah kumulatif satu sesi penuh (termasuk token `cache_read` yang dikirim ulang di tiap turn untuk agent tertentu seperti Codex Desktop). Daftar `TODAY` hanya menjumlahkan token harian yang tercatat di database untuk tanggal UTC hari ini.
- **Apakah Boros Token mengirim data keluar?**
  Tidak. Server hanya berjalan di `localhost:4000` dan menyimpan data di file lokal `boros.db`.

## Struktur berkas

```text
boros-token/
├── dashboard_server.js         # Entrypoint server HTTP, SSE, REST API, dan poller bawaan
├── boros-agent-poller.py       # Poller multi-agent persisten (standalone)
├── package.json                # Metadata proyek & skrip npm start/test (zero deps)
├── src/
│   ├── db.js                   # Skema SQLite dan helper query (boros.db)
│   └── pricing_registry.js     # Registri tarif token per 1M token
├── public/
│   ├── index.html              # UI web dashboard
│   └── favicon.png             # Ikon dashboard
├── senders/                    # Skrip penerima telemetri JSON (DRY) & wrapper CLI
├── docs/
│   └── assets/
│       └── banner.svg          # Banner header README
├── assets/
│   ├── icons/                  # Brandmark dan ikon agent
│   └── screenshots/            # Tangkapan layar dashboard dan BorosBar
├── menubar/                    # Aplikasi macOS native BorosBar (SwiftUI/AppKit)
├── scripts/
│   ├── swiftbar/               # Plugin & helper SwiftBar (legacy)
│   └── *.sh / check_tokens.py  # Skrip start/stop/restart, autostart, dan utility
└── tests/                      # Unit test Node.js dan Python
```

## Dukungan dan lisensi

Jika Boros Token membantu pekerjaan harian Anda, dukungan dapat dikirim melalui [Saweria](https://saweria.co/januarsyah). Proyek ini dirilis di bawah [MIT License](LICENSE).
