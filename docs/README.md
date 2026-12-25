# Dokumentasi Affiliate Clipper Suite

Daftar dokumen catatan pengembangan per fase.

| Dokumen | Isi |
| --- | --- |
| [`FASE-5-GUARDRAIL-ANALYTICS.md`](./FASE-5-GUARDRAIL-ANALYTICS.md) | Bagian 5 — Guardrail Analytics & Review Loop: evaluasi H+1/H+3/H+7 (`WINNER`/`AVERAGE`/`FLOP`), tab Sheets `PerformanceReview`, Winning Hooks → Gemini, tab ke-5 Analytics & Review Loop, `scripts/cleanup-temp.ps1`, hasil uji 42 test + build + runtime |
| [`FASE-4-DASHBOARD-WEB-MODUL-3.md`](./FASE-4-DASHBOARD-WEB-MODUL-3.md) | Fase 4 — Dashboard Web real-time (4 tab + Terminal Log SSE), streaming media lokal, Settings & System Status, kerangka Modul 3 (Publish & Scheduler + catch-up anti-spam), `start-suite.bat`, hasil uji 35 test + build + smoke test browser |
| [`FASE-3-MODUL-2-PRODUKSI.md`](./FASE-3-MODUL-2-PRODUKSI.md) | Modul 2 — Mesin Produksi: preset terpisah, Gemini (`@google/generative-ai`), ElevenLabs, FFmpeg anti-duplikat GPU, endpoint modular, status `SCRIPT_READY` → `EDITED`, event SSE, hasil render sampel live |
| [`../README.md`](../README.md) | Gambaran umum suite, guardrail, konfigurasi `.env`, endpoint, struktur folder, cara menjalankan |

## Ringkasan Status Modul

| Modul | Status | Catatan |
| --- | --- | --- |
| Modul 1 — Scrape & Dokumentasi | Selesai (Fase 2) | `yt-dlp` lokal, antrean maks 2 unduhan paralel, retry jaringan maks 2x, struktur `media/asset/sesi(DD.MM.YYYY)/<job>/{raw,assets,final}`, `raw/info.json`, dokumentasi 15 kolom ke `ScrapeDocumentation` / fallback `data/state/sheets_fallback.json`, state `data/state/queue.db.json` |
| Modul 2 — Edit Video & Metadata | Selesai (alur baru) | `POST /api/produce/:jobId/metadata` (Gemini → judul, deskripsi, hashtag, keywords, meta untuk TikTok Affiliate/IG Reels/YouTube Shorts/FB Pro → `assets/metadata.json`) → `PATCH .../metadata` (edit manual) → `POST .../render` / `.../all` (FFmpeg `h264_nvenc` → fallback `libx264`, **tanpa voiceover**: audio asli dipertahankan, opsional trim/mute) → `EDITED`. Endpoint legacy `script`/`voiceover` tetap tersedia. Preview video sumber via `GET /api/jobs/:id/source-video`. |
| Modul 3 — Publish & Scheduler | Siap pakai (Fase 4) | `GET /api/publish/ready`, `POST /api/publish/:jobId/schedule`, `POST /api/publish/:jobId/mark-posted`, `POST /api/publish/:jobId/open-folder`; `config/schedule.json` (jam tayang + catch-up jeda 15–30 menit), `config/accounts.example.json`; status `SCHEDULED` / `POSTED` tersinkron ke `queue.db.json` + Google Sheets/fallback. Upload otomatis platform tetap belum diaktifkan |
| Dashboard Web | Selesai (Fase 4 + Bagian 5) | React 19 + Vite 8 + CSS modern; 5 tab (Scrape, Production, Publish & Scheduler, Settings & Status, Analytics & Review Loop), card grid responsif, preview video HTML5, Terminal Log real-time di bawah via `GET /api/events`, `start-suite.bat` (API 4000 + Web 5173 + buka browser) |
| Analytics & Review Loop | Selesai (Bagian 5) | `GET /api/analytics`, `POST /api/analytics/:jobId/evaluate`, `POST /api/analytics/:jobId/mark-winning`, `GET/DELETE /api/analytics/winning-hooks`; metrik H+1/H+3/H+7 di `queue.db.json` + tab Sheets `PerformanceReview` (fallback `performance_fallback.json`); `winning_hooks.json` dipelajari Gemini otomatis; `scripts/cleanup-temp.ps1` pembersih aman `data/temp/` |

## Catatan Kebutuhan Eksternal

- `GEMINI_API_KEY` dan `ELEVENLABS_API_KEY` di `.env` belum diisi saat dokumentasi ini dibuat; tombol **Generate Naskah AI**, **Generate Voiceover ElevenLabs**, dan **Produksi Otomatis Penuh** nonaktif sampai kunci diisi lalu API di-restart. Edit naskah manual, render (bila voiceover tersedia), dan seluruh Modul 3 tetap dapat diuji.
- `GOOGLE_SHEETS_ID` + `config/google-service-account.json` belum diisi; sistem berjalan pada mode fallback lokal (`data/state/sheets_fallback.json`). Indikator di tab Settings menampilkan "Fallback lokal".
- GPU NVIDIA (GTX 1650) + FFmpeg di `D:\NURROKHIM STL\system-ffmpeg\bin` terdeteksi; probe `h264_nvenc` tersedia (±1,1–1,3 detik).
- Upload ke platform (TikTok Shop/keranjang kuning, IG Reels, YouTube Shorts, FB Pro) tetap **manual**; Modul 3 menyiapkan paket konten, folder file final, jadwal, dan pencatatan status.
