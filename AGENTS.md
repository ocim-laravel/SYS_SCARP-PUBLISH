# AGENTS.md — Panduan Agent (Affiliate Clipper Suite)

> Terakhir diperbarui: 2026-12-25 ~13:48 UTC (20:48 WIB).
> Baca file ini + ADR codebase-memory sebelum melanjutkan pekerjaan agar tidak miss komunikasi antar sesi.

## 0. Kontinuitas lintas sesi (Codebase Memory — WAJIB)

- MCP `codebase-memory` terpasang global di `C:\Users\ASUS\.config\opencode\opencode.json` dan terhubung ke daemon **permanent** (autostart saat login lewat `Startup\codebase-memory-daemon.vbs`).
- **Project index CBM untuk workspace ini: `affiliate-clipper-suite`** (diambil dari `package.json.name`), BUKAN `SYS_SCARP & PUBLISH`. Root: `D:/NURROKHIM STL/PROJECT/SYS_SCARP & PUBLISH`.
- Watcher/auto-index CBM dimatikan (`auto_index=false`, `auto_watch=false`, `watcher_enabled=false`) dan project ini bukan repo git. Jadi index harus di-refresh manual.

### Saat memulai / melanjutkan sesi
1. `index_status(project="affiliate-clipper-suite")` — cek `indexed_at`, jumlah node/edge, dan status siap.
2. `manage_adr(project="affiliate-clipper-suite", mode="get")` — baca ADR, terutama bagian **STATUS & HANDOFF**.
3. Navigasi kode dengan `search_graph` / `query_graph` / `trace_path` / `get_file_outline` / `get_code_snippet`, atau `get_architecture` untuk gambaran struktur — sebelum membaca file mentah dengan grep/read.
4. Cek status layanan: API `GET http://127.0.0.1:4000/api/health` dan `/api/status` (Web di `http://localhost:5173`).

### Sebelum mengakhiri sesi / setelah mengubah kode
1. Re-index:
   `index_repository(repo_path="D:/NURROKHIM STL/PROJECT/SYS_SCARP & PUBLISH", mode="full", name="affiliate-clipper-suite")`
2. Perbarui ADR lewat `manage_adr(project="affiliate-clipper-suite", mode="set_sections", section_updates={"## STATUS & HANDOFF": "..."})` (atau `mode="update"`) — catat perubahan, keputusan, dan status terbaru.
3. Perbarui bagian **Status terakhir** di file ini bila ada perubahan penting.

### Aturan daemon CBM
- Daemon harus `active (permanent)`. Cek lewat terminal:
  `"D:\NURROKHIM STL\TOOLS\codebase-memory\node_modules\codebase-memory-mcp\bin\codebase-memory-mcp.exe" daemon status`
- Jangan menjalankan `daemon stop` atau membiarkan daemon kembali session-managed tanpa alasan; mode session-managed pernah menyebabkan notifikasi error di OpenCode: `CBM daemon could not start within 30000 ms` + `Invalid MCP stdio message ... id: expected string, received null`.
- Jika daemon mati: jalankan `codebase-memory-mcp.exe daemon start`.

## 1. Identitas & status proyek

- **Affiliate Clipper Suite** v0.2.0, Node.js >=20.12 ESM, npm workspaces `apps/api` + `apps/web`.
- Backend: Express 5 di `http://127.0.0.1:4000`. Frontend: React 19 + Vite 8 di `http://localhost:5173`. Launcher: `start-suite.bat`.
- Alur utama: **Scrape** (yt-dlp) → **Produksi** (metadata AI Gemini 4 platform → render FFmpeg NVENC, tanpa voiceover) → **Publish** (`SCHEDULED` → `POSTED`, upload manual) → **Analytics & Review Loop** (H+1/H+3/H+7, Winning Hooks).
- State utama: `data/state/queue.db.json` (mirror `jobs.json`); sinkron Google Sheets (`ContentQueue`, `ScrapeDocumentation`, `PerformanceReview`) dengan fallback `data/state/sheets_fallback.json`, `data/state/performance_fallback.json`; winning hooks di `data/state/winning_hooks.json`.
- Dokumentasi: `README.md`, `docs/README.md`, `docs/FASE-3-MODUL-2-PRODUKSI.md`, `docs/FASE-4-DASHBOARD-WEB-MODUL-3.md`, `docs/FASE-5-GUARDRAIL-ANALYTICS.md`.

## 2. Fitur terbaru (25 Des 2026) yang belum tercatat lengkap di README/docs

- **Progres terpadu:** `apps/api/src/services/progress.js` (`createProgress`) mempublikasikan event SSE `task.progress`; UI di `apps/web/src/components/TaskProgress.jsx` (`GlobalProgressPanel`, `ActiveTaskList`, `ProgressMeter`, `SelfProgress`) + `apps/web/src/lib/progress.js`.
- **B-Roll Visual Produk:** file `assets/product_broll.<ext>` (mp4/mov/m4v/webm/mkv/jpg/jpeg/png/webp) via `GET/POST/DELETE /api/produce/:jobId/product-broll` (upload maks 200 MB), otomatis di-overlay FFmpeg pada 5 detik terakhir render. Preset `config/presets.json` → `product_broll`: `enabled`, `basename: "product_broll"`, `duration_seconds: 5`, `width_ratio: 0.62`.
- **Catatan runtime:** proses API/Web yang sedang berjalan (start ~20:03 WIB) masih memakai kode lama — `GET /api/produce/:jobId/product-broll` mengembalikan 404. Restart API/Web (`npm run dev:api` / `npm run dev:web` / `start-suite.bat`) agar fitur baru aktif.
- Verifikasi terakhir (2026-12-25 13:45 UTC): `npm test` → **42 pass, 0 fail**; `npm run build` → sukses.

## 3. Cara menjalankan & verifikasi

- `npm test` (42 test API), `npm run build` (Vite), `npm run dev` / `npm run dev:api` / `npm run dev:web`, `npm run check:binaries`, `npm run cleanup:temp`.
- Health: `GET http://127.0.0.1:4000/api/health`; kapabilitas: `GET http://127.0.0.1:4000/api/status`.
- Endpoint lengkap ada di `README.md` bagian "Endpoint API".

## 4. Guardrail yang tidak boleh dilanggar

- Cache/temp/media/data besar wajib di Drive D (`data/...`, `media/asset`); `.npmrc` mengarahkan cache npm ke `data/cache/npm`; `env.js` mengarahkan `TEMP`/`TMP` proses API ke `data/temp`.
- Scrape paralel maks **2**; render serial maks **1**; encoder `h264_nvenc` fallback `libx264`; output AV1 ditolak keras.
- Upload ke platform tetap manual; `/api/settings` tidak pernah mengirim API key ke browser.
- Root path mengandung spasi dan `&`: selalu `spawn` dengan argumen array (`shell:false`), kutip path, dan PowerShell `-LiteralPath`.
- Jangan pernah menampilkan/menulis nilai rahasia `.env` atau `config/google-service-account.json` ke chat, log, atau file publik.
- Jangan hapus/ubah `media/asset`, `data/state`, atau file milik user tanpa izin.

## 5. Status terakhir (snapshot 2026-12-25 ~20:48 WIB / 13:48 UTC)

- **codebase-memory:** daemon permanent aktif; index `affiliate-clipper-suite` siap (index terakhir 2026-12-25 ~13:48 UTC) — **87 file, 1.303 node, 3.915 edge** (termasuk `progress.js`, `TaskProgress.jsx`, fitur product B-Roll, dan `AGENTS.md`).
- **API & Web:** berjalan dengan kode terbaru (restart 2026-12-26 ~01:19 lokal / 18:19 UTC): API `127.0.0.1:4000` health OK, Web `127.0.0.1:5173` HTTP 200; capabilities lengkap (yt-dlp, ffmpeg, h264_nvenc, Gemini, ElevenLabs, Sheets, jobs total 3).
- **`.env`:** Gemini, ElevenLabs, Google Sheets terkonfigurasi (`configured: true`); encoder `h264_nvenc` tersedia; `yt-dlp` tersedia.
- **Queue (3 job):**
  - `DOWNLOADED` — "Tes Modul 1 Zoo" (job sampel lama)
  - `SCHEDULED` — "video motifasi", `schedule_at` 2026-12-26T13:41:00Z
  - `EDITED` — "video fun"
- **Sesi 25 Des 2026:** perbaikan error notification codebase-memory (daemon session-managed → permanent + autostart login), refresh index CBM, update ADR, pembuatan `AGENTS.md`. Tidak ada perubahan kode aplikasi.

> Saat melanjutkan: mulai dari langkah di bagian 0, lalu perbarui snapshot ini setelah selesai bekerja.
