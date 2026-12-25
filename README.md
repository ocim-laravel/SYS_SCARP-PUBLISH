# Affiliate Clipper Suite

Aplikasi lokal untuk alur **Scrape → Produksi (naskah, voiceover, render) → Publish terjadwal → Review Loop H+1/H+3/H+7** dengan tiga modul independen, dashboard web 5 ruang kerja (React + Vite), dan pembaruan real-time lewat Server-Sent Events (SSE).

## Status saat ini (Bagian 5 — Guardrail & Review Loop Selesai)

- **Modul 1 (Scrape & Dokumentasi):** `POST /api/scrape` menerima satu atau banyak URL (TikTok, IG Reels, YouTube Shorts). `yt-dlp` portable di `bin/yt-dlp.exe` menyimpan video ke `media/asset/sesi(DD.MM.YYYY)/<nama-video>/raw/` di Drive D, mencatat `raw/info.json` + `metadata.json`, maks **2 unduhan paralel**, retry jaringan maks **2x**, dan menulis dokumentasi 15 kolom ke Google Sheets `ScrapeDocumentation` (fallback `data/state/sheets_fallback.json`). Status awal `DOWNLOADED`.
- **Modul 2 (Edit Video & Metadata — alur baru tanpa voiceover):** langkah modular `POST /api/produce/:jobId/metadata` (Gemini → **judul, deskripsi, hashtag, keywords, dan meta** untuk TikTok Affiliate, IG Reels, YouTube Shorts, FB Pro → `assets/metadata.json`, status `SCRIPT_READY`) → `PATCH /api/produce/:jobId/metadata` (edit metadata manual per platform) → `POST /api/produce/:jobId/render` (FFmpeg GPU `h264_nvenc`, fallback `libx264`, antrean serial, **tanpa voiceover**: audio asli video sumber dipertahankan, opsional `trimStart`/`trimEnd`/`muteAudio` → `final/ready_to_upload.mp4`, status `EDITED`). Tersedia juga `POST /api/produce/:jobId/all` (metadata AI → render otomatis). Endpoint legacy `/script`, `/voiceover` tetap ada untuk kompatibilitas API. Semua parameter di `config/presets.json` (`metadata` & `script`).
- **Modul 3 (Publish & Scheduler):** `GET /api/publish/ready` (item `EDITED` / `SCHEDULED` / `POSTED`), `POST /api/publish/:jobId/schedule` (jadwal manual atau otomatis dari `config/schedule.json`), `POST /api/publish/:jobId/mark-posted` (status `POSTED`), `POST /api/publish/:jobId/open-folder` (buka Explorer dan sorot `final/ready_to_upload.mp4`). Scheduler punya **catch-up anti-spam**: jam tayang pilihan + jeda acak **15–30 menit** saat laptop baru menyala/antrean kosong. Upload ke platform tetap manual (keranjang kuning); endpoint legacy Fase 3 (`/api/publish`, `/api/publish/plan`, `/api/publish/:id/published`) tetap tersedia.
- **Dashboard Web (React + Vite, CSS modern):** 5 tab modular independen — **Scrape Studio**, **Production Studio**, **Publish & Scheduler**, **Settings & Status**, **Analytics & Review Loop** — plus **Terminal Log Real-Time** di bagian bawah yang terhubung langsung ke `GET /api/events` (menampilkan progres yt-dlp, Gemini, ElevenLabs, FFmpeg/NVENC, Sheets, publish, analytics, queue). Tata letak card grid responsif tanpa horizontal scroll (diuji 1440px & 390px).
- **Bagian 5 — Analytics & Review Loop:** `services/evaluator.js` menjadwalkan review video `POSTED` pada **H+1, H+3, H+7** dengan metrik `views`, `likes`, `comments`, `clicks`, dan `status_performa` (`WINNER`/`AVERAGE`/`FLOP`) di `queue.db.json` + tab Google Sheets `PerformanceReview` (fallback `data/state/performance_fallback.json`). Tombol **Jadikan Referensi Winning Hook** mengekstrak pola hook + struktur naskah ke `data/state/winning_hooks.json`; `gemini.js` otomatis menyisipkan referensi tersebut ke prompt setiap Generate Naskah AI. Skrip `scripts/cleanup-temp.ps1` (`npm run cleanup:temp`) membersihkan `data/temp/` dengan aman tanpa menyentuh `media/asset/` maupun job `FAILED`/`ERROR`.
- **Streaming media lokal:** `GET /api/jobs/:id/video`, `GET /api/jobs/:id/voiceover`, dan `GET /api/media/...` (Range/206 didukung, path dibatasi di dalam `media/asset`).
- **API:** Express 5 di `http://127.0.0.1:4000` (bind lokal). **Web:** Vite di `http://localhost:5173`.
- **Launcher:** `start-suite.bat` di root proyek menjalankan API (port 4000) + Web (port 5173) sekaligus dan membuka browser.

## Dokumentasi

- [`docs/README.md`](docs/README.md) — indeks dokumentasi & ringkasan status modul.
- [`docs/FASE-5-GUARDRAIL-ANALYTICS.md`](docs/FASE-5-GUARDRAIL-ANALYTICS.md) — catatan Bagian 5 (evaluator H+1/H+3/H+7, tab `PerformanceReview`, winning hooks → Gemini, tab Analytics & Review Loop, `cleanup-temp.ps1`, hasil uji).
- [`docs/FASE-4-DASHBOARD-WEB-MODUL-3.md`](docs/FASE-4-DASHBOARD-WEB-MODUL-3.md) — catatan lengkap Fase 4 (dashboard web, terminal SSE, scheduler catch-up, settings, start-suite.bat, hasil uji).
- [`docs/FASE-3-MODUL-2-PRODUKSI.md`](docs/FASE-3-MODUL-2-PRODUKSI.md) — catatan Fase 3 (preset, endpoint produksi, layanan, event SSE, hasil render sampel live).

## Cara Menjalankan

### Sekali klik (Windows)

1. Pastikan Node.js ≥ 20.12 terpasang dan dependensi sudah terpasang (`npm install` di root; cache npm otomatis ke Drive D via `.npmrc`).
2. Klik dua kali **`start-suite.bat`** di root proyek.
3. Script membuka dua jendela:
   - `Affiliate Clipper API (4000)` → `npm run start -w @affiliate-clipper/api`
   - `Affiliate Clipper Web (5173)` → `npm run dev -w @affiliate-clipper/web`
4. Browser otomatis dibuka ke **http://localhost:5173**. Biarkan kedua jendela tetap terbuka; tutup keduanya untuk menghentikan layanan.

> Jika port 4000/5173 masih dipakai sesi lama, tutup jendela API/Web lama terlebih dahulu (script menampilkan peringatan).

### Manual (terminal)

```powershell
npm install                                     # cache npm di Drive D (lihat .npmrc)
npm run check:binaries                          # opsional: cek yt-dlp / ffmpeg / ffprobe
npm run dev                                     # API (4000) + Web (5173) lewat concurrently
# atau terpisah:
npm run dev:api                                 # http://127.0.0.1:4000
npm run dev:web                                 # http://localhost:5173
```

- Web UI: `http://localhost:5173`
- API health: `http://127.0.0.1:4000/api/health`
- Build produksi UI: `npm run build` (atau `npm --workspace=apps/web run build`) → `apps/web/dist`
- Test API: `npm test` → **42 test** (29 test Fase 2–3 + 8 test Fase 4 + 5 test Bagian 5).
- Bersihkan temp Drive D dengan aman: `npm run cleanup:temp` (opsional `-DryRun` / `-MinAgeMinutes 30`).

## Lima Ruang Kerja Web

| Tab | Isi |
| --- | --- |
| **1. Scrape Studio** | Textarea multi-baris untuk URL satuan/massal + Custom Title opsional (+ cookies opsional). Tombol **Mulai Scrape** memanggil `POST /api/scrape`. Hasil scrape menampilkan tombol **Putar Video** untuk preview/play video sumber hasil unduhan (`GET /api/jobs/:id/source-video`, Range 206) + status, platform, path lokal Drive D, filter status. |
| **2. Edit Video Studio** | Daftar job `DOWNLOADED`, `SCRIPT_READY` (metadata siap), `EDITED` (+ `FAILED` untuk coba ulang). Workspace: **Preview Video Sumber**, **Generate Metadata AI** (judul, deskripsi, hashtag, keywords, cover text, audiens, tips posting, catatan untuk 4 platform) + editor metadata per platform + **Simpan Metadata**, pengaturan **trim mulai/selesai & bisukan audio**, **Edit / Render Video Final** (FFmpeg NVENC, tanpa voiceover), **Edit Otomatis (Metadata + Video)**, serta **Preview Video Final** `final/ready_to_upload.mp4`. |
| **3. Publish & Scheduler** | Daftar video `EDITED` (siap tayang) + timeline `SCHEDULED` + riwayat `POSTED`. Checkbox target platform (TikTok Affiliate, IG Reels, YouTube Shorts, FB Pro), preview **Metadata AI per platform**, tombol **Salin Paket Konten (1-Klik)** (menyalin judul + deskripsi + hashtag + meta per platform terpilih ke clipboard dan membuka folder final di Explorer), **Jadwalkan** (manual atau otomatis), **Tandai Posted**, dan info aturan jadwal. |
| **4. Settings & Status** | Indikator Gemini, ElevenLabs, Google Sheets, yt-dlp, FFmpeg, FFprobe; status encoder GPU `h264_nvenc` (probe + tombol uji ulang); sisa ruang Drive C & D; editor preset suara ElevenLabs (`voice_id`, `stability`, `similarity_boost`, `style`, `useSpeakerBoost`, `modelId`) yang disimpan ke `config/presets.json`; ringkasan `config/schedule.json` & template akun. |
| **5. Analytics & Review Loop** | Antrean video `POSTED` yang masuk jadwal cek **H+1 / H+3 / H+7** (filter: Masuk jadwal cek, Jatuh tempo, Sudah dievaluasi, Semua POSTED). Form metrik `views`/`likes`/`comments`/`clicks`, `status_performa` (Otomatis/WINNER/AVERAGE/FLOP), catatan, tombol **Simpan Evaluasi** + **Jadikan Referensi Winning Hook**, serta koleksi **Winning Hooks** yang aktif dipelajari Gemini AI. |

**Terminal Log Real-Time** tampil sebagai dock di bagian bawah semua tab. Satu koneksi `EventSource('/api/events')` dipakai bersama untuk log dan refresh data otomatis. Tersedia toggle auto-scroll, Salin log, Bersihkan, serta indikator status SSE.

## Guardrail utama

| Area | Aturan |
| --- | --- |
| Drive | Cache npm, temp, cache yt-dlp, media, dan data ada di **Drive D**. `.npmrc` mengarahkan cache npm ke `data/cache/npm`. `TEMP`/`TMP`/`TMPDIR` proses API dan child process diarahkan ke `data/temp`; yt-dlp memakai `--cache-dir data/cache/yt-dlp`. |
| Modul 1 (Scrape) | Maksimal **2 unduhan paralel** (`MAX_CONCURRENT_SCRAPES=2`, nilai lebih besar dibatasi). Retry otomatis maksimal **2 kali** hanya untuk timeout/error jaringan. Nama folder disanitasi dari emoji/karakter ilegal Windows dan dibatasi **60 karakter**. Video mentah `.mp4` + `raw/info.json` disimpan di `raw/`. |
| Encoder | Utama `h264_nvenc` (GTX 1650 Turing) dengan **probe runtime** singkat (preset `p4`, `cq 23`) terlebih dahulu; fallback otomatis ke `libx264` bila gagal. **AV1 ditolak keras** (`ENCODER_NOT_ALLOWED`). |
| Antrean render | Maksimal **1 job aktif** (`MAX_CONCURRENT_RENDERS=1` dipaksa di kode). Semua pemanggil `renderVideo` masuk antrean serial di `ffmpeg.js`. |
| Anti-duplikat | Transform ringan dari `preset.transform`: zoom **1.03x** halus (scale 1112×1978 → crop 1080×1920) + `eq` brightness/contrast/saturation ringan. |
| Audio final | Audio asli video sumber dibuang; voiceover dinormalisasi `loudnorm`; BGM opsional (`assets/bgm.mp3`) di-mix `amix` + `volume` bila tersedia. |
| Subtitle | Burn-in prioritas **`assets/captions.ass` lalu `assets/captions.srt`**; ASS mengikuti gaya preset (Arial 64, bold, outline 5, shadow 1, margin bawah 260). |
| Output final | `yuv420p`, 1080×1920 @ 30 fps, H.264, AAC 48 kHz stereo, `+faststart`, loop video (`-stream_loop -1 -shortest`), metadata & bit-exact dibersihkan. |
| Modul 3 (Publish) | Scheduler memakai zona waktu `Asia/Jakarta` dari `config/schedule.json`. Catch-up: mulai `startDelayMinutes` (5) menit dari sekarang, jeda acak **15–30 menit**, maks **4 item** per jendela sebelum jam tayang pilihan berikutnya. Jadwal never in the past; upload otomatis platform belum diaktifkan. |
| Media streaming | `GET /api/media/...` hanya melayani file di dalam `MEDIA_BASE_DIR`; path traversal, drive absolut, dan karakter ilegal ditolak `403 UNSAFE_PATH`. |
| Analytics & Review Loop | Hanya job `POSTED`/`PUBLISHED` yang bisa dievaluasi. Metrik H+1/H+3/H+7 disimpan di `queue.db.json` + tab Sheets `PerformanceReview` (fallback `data/state/performance_fallback.json`). Winning hooks disimpan di `data/state/winning_hooks.json` (maks 100; prompt Gemini memakai maks 5 referensi terbaru) dan hanya mempelajari **pola**, bukan menyalin kalimat. |
| Cleanup temp | `scripts/cleanup-temp.ps1` hanya menyentuh `data/temp/`; memvalidasi path keras, melewati reparse point, file lebih baru dari `-MinAgeMinutes` (default 10), dan melindungi token/path job `FAILED`/`ERROR`. `media/asset/`, `data/state/`, dan `data/cache/` tidak pernah disentuh. |
| ElevenLabs akun gratis | Hanya voice kategori `premade` yang diizinkan API (kuota 10.000 karakter/bulan). Bila voice preset/env adalah library/professional (`HTTP 402 Free users cannot use library voices`), `elevenlabs.js` otomatis mengambil daftar `/v1/voices` dan beralih ke premade voice (`Sarah` `EXAVITQu4vr4xnSDxMaL`, fallback `Liam`/`Jessica`/`George`) tanpa dihitung retry error. |
| Path | Root mengandung spasi dan `&`; semua proses memakai argumen array (tanpa shell), path dikutip, dan PowerShell memakai `-LiteralPath`. Script npm memanggil CLI lewat path relatif `node ...`. `start-suite.bat` memakai `cd /d "%~dp0"` dan tanda kutip untuk semua path. |
| Rahasia | `.env`, kredensial JSON Google, cookies, `bin/`, `media/`, dan `data/` di-ignore Git. Endpoint `/api/settings` tidak pernah mengirim nilai API key ke browser. |

## Konfigurasi `.env`

Wajib diisi untuk produksi penuh:

| Key | Fungsi |
| --- | --- |
| `GEMINI_API_KEY` | Naskah transformatif + segmen caption. |
| `GEMINI_MODEL` | Default `gemini-3.5-flash-lite` (model `gemini-2.5-flash` sudah tidak tersedia untuk pengguna baru). |
| `ELEVENLABS_API_KEY` | Voiceover TTS. |
| `ELEVENLABS_VOICE_ID` | Opsional; default `EXAVITQu4vr4xnSDxMaL` (Sarah, kategori **premade** — aman untuk akun gratis). Jika kosong, API memakai `preset.elevenlabs.voiceId`, lalu otomatis memilih premade voice. Voice library/professional (mis. Elara `v0BDBRzkDfMWBTyRzQZr`) ditolak HTTP 402 di akun gratis dan otomatis dialihkan ke premade voice. |
| `ELEVENLABS_MODEL_ID` | Default `eleven_multilingual_v2` (dapat dioverride dari `presets.json`). |
| `GOOGLE_SHEETS_ID` | ID spreadsheet (bagian URL antara `/d/` dan `/edit`). |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path service account JSON, default `config/google-service-account.json`. |
| `YTDLP_COOKIES_PATH` | Fallback cookies opsional, default `config/cookies.txt` (dipakai bila file ada). |
| `MAX_CONCURRENT_SCRAPES` | Default `2`; maksimal 2 unduhan paralel (nilai lebih besar dibatasi). |
| `YTDLP_CACHE_DIR` | Default `data/cache/yt-dlp` (Drive D). |
| `YTDLP_MAX_RETRIES` | Default `2`; retry otomatis maksimal 2 kali untuk timeout/jaringan. |
| `PREFERRED_ENCODER` | `h264_nvenc` (utama) atau `libx264`; nilai lain dipaksa `h264_nvenc`. |
| `MAX_CONCURRENT_RENDERS` | Dipaksa `1` demi guardrail GPU. |
| `API_HOST` / `API_PORT` / `WEB_PORT` | Default `127.0.0.1`, **`4000`**, `5173`. |
| `PRESETS_PATH` / `SCHEDULE_CONFIG_PATH` | Opsional; override path `config/presets.json` / `config/schedule.json` (dipakai juga oleh test). |

### Google Sheets

1. Buat spreadsheet, isi `GOOGLE_SHEETS_ID`.
2. Buat service account Google, unduh JSON-nya ke `config/google-service-account.json`.
3. Share spreadsheet ke email service account sebagai **Editor**.
4. Saat pertama dipakai, API otomatis membuat/menyesuaikan header tab sesuai `scripts/backup-sheets-schema.json`:
   - `ContentQueue` (30 kolom) — antrean lintas modul untuk Modul 2 & 3 (termasuk `status`, `schedule_at`, `published_at`, `publish_url`, `platform_video_id`).
   - `ScrapeDocumentation` (15 kolom) — dokumentasi Modul 1 termasuk `relative_path`, `local_path`, `final_video_path`, `status`.
   - `PerformanceReview` (34 kolom, Bagian 5) — evaluasi `h1_*`/`h3_*`/`h7_*` (`checked_at`, `views`, `likes`, `comments`, `clicks`, `status_performa`), `latest_*`, `winning_hook_id`, `notes`.
5. Status yang dikenal: `DOWNLOADED`, `SCRIPT_READY`, `EDITED`, `SCHEDULED`, `PUBLISHING`, `POSTED`, `PUBLISHED` (legacy), `FAILED`.

Jika `GOOGLE_SHEETS_ID` / file kredensial belum diisi atau Google API gagal, **sistem tidak crash**: dokumentasi/status dicatat ke `data/state/sheets_fallback.json`, evaluasi performa ke `data/state/performance_fallback.json` (keduanya upsert berdasarkan `job_id`), dan state utama tetap di `data/state/queue.db.json` (mirror `data/state/jobs.json`).

## Konfigurasi Modul 3

### `config/schedule.json`

| Key | Default | Arti |
| --- | --- | --- |
| `enabled` | `true` | Aktifkan scheduler otomatis. |
| `timezone` | `Asia/Jakarta` | Zona waktu jam tayang. |
| `timeSlots` | `07:00, 11:30, 16:30, 20:00` | Jam tayang pilihan (satu video per slot). |
| `activeDays` | `mon`–`sun` | Hari aktif (`sun,mon,tue,wed,thu,fri,sat`). |
| `minLeadMinutes` | `2` | Jarak minimum dari sekarang untuk slot otomatis. |
| `catchUp.enabled` | `true` | Aktifkan catch-up saat antrean kosong & jam tayang masih jauh. |
| `catchUp.minGapMinutes` / `maxGapMinutes` | `15` / `30` | Jeda acak antar-unggahan catch-up. |
| `catchUp.startDelayMinutes` | `5` | Catch-up pertama dimulai sekian menit dari sekarang. |
| `catchUp.triggerIfNextSlotFartherThanMinutes` | `60` | Catch-up dimulai bila jam tayang berikutnya lebih jauh dari nilai ini. |
| `catchUp.maxItemsPerWindow` | `4` | Maksimum item catch-up sebelum jam tayang berikutnya. |
| `defaultPlatforms` | `tiktok_affiliate, ig_reels, youtube_shorts` | Platform terpilih default di UI. |
| `platforms` | 4 platform | Katalog `id` + `label`: `tiktok_affiliate`, `ig_reels`, `youtube_shorts`, `fb_pro`. |

Contoh: jam 09:00 WIB (jam tayang berikutnya 11:30) → catch-up mulai 09:05, lalu 09:20–09:35, 09:35–10:05, 10:05–10:35 (maks 4 item), item ke-5 kembali ke 11:30 WIB. Hari biasa/akhir pekan tetap mengikuti `activeDays`.

### `config/accounts.example.json`

Template mapping akun & niche (salin menjadi `config/accounts.json` bila perlu): `id`, `label`, `enabled`, `niche`, `language`, `defaultPlatforms`, `scheduleProfile`, `presetVoiceId`, dan detail per platform (`tiktok_affiliate`, `ig_reels`, `youtube_shorts`, `fb_pro`). Jangan menaruh password/token di file ini.

## Endpoint API

| Method | Path | Keterangan |
| --- | --- | --- |
| GET | `/api/health` | Health check. |
| GET | `/api/status` | Kapabilitas binary/env, preset, antrean render, ringkasan job, event terbaru. |
| GET | `/api/events` | SSE: `hello`, `suite` (semua event), `log` (log real-time). Dipakai Terminal Log & refresh otomatis. |
| GET | `/api/jobs` | Daftar job dari `queue.db.json` (`?status=`, `?source=sheets`, `?source=fallback`). |
| GET | `/api/jobs/:id` | Detail satu job. |
| GET | `/api/jobs/:id/video` | Stream `final/ready_to_upload.mp4` (Range/206). |
| GET | `/api/jobs/:id/voiceover` | Stream `assets/voiceover.mp3` (Range/206). |
| GET | `/api/media?path=...` | Stream file apa pun di dalam `media/asset` (relatif terhadap `media/asset`). |
| GET | `/api/media/<relatif>` | Sama seperti di atas dengan path di URL. Mendukung Range/206. |
| POST | `/api/scrape` | Body `{ urls: [...], customTitle?, cookiesPath? }` (atau `{ url }`). Maks 2 unduhan paralel. |
| GET | `/api/jobs/:id/source-video` | Stream video sumber hasil scrape (`raw`) untuk preview/play di Scrape Studio & Edit Video Studio (Range/206). |
| POST | `/api/produce/:jobId/metadata` | **Alur baru.** Gemini → `platform_metadata` (judul, deskripsi, hashtag, keywords, meta) untuk TikTok Affiliate, IG Reels, YouTube Shorts, FB Pro + `assets/metadata.json`, status `SCRIPT_READY`. Body opsional `{ topic }`. |
| PATCH | `/api/produce/:jobId/metadata` | Simpan edit metadata per platform `{ platforms: { [platformId]: {...} } }` → `assets/metadata.json`. |
| POST | `/api/produce/:jobId/render` | **Alur baru tanpa voiceover.** FFmpeg antrean serial (audio asli dipertahankan) → `final/ready_to_upload.mp4`, status `EDITED`. Body opsional `{ trimStart?, trimEnd?, muteAudio? }` atau `{ edit: {...} }`. |
| POST | `/api/produce/:jobId/all` | Jalankan `metadata` → `render` berurutan (tanpa voiceover). Body opsional `{ topic?, trimStart?, trimEnd?, muteAudio? }`. |
| POST | `/api/jobs/:id/produce` | Alias kompatibilitas untuk `/api/produce/:jobId/all`. |
| POST | `/api/produce/:jobId/script` | *Legacy.* Gemini → naskah + `assets/captions.ass`/`.srt` + draft, status `SCRIPT_READY`. |
| PATCH | `/api/produce/:jobId/script` | *Legacy.* Simpan edit naskah manual + regenerate caption. |
| POST | `/api/produce/:jobId/voiceover` | *Legacy.* ElevenLabs → `assets/voiceover.mp3` (tidak dipakai UI alur baru). |
| GET | `/api/analytics` | **Bagian 5.** Ringkasan review loop: `queue` video POSTED + `schedule` H+1/H+3/H+7, `counts`, `winningHooks`, `config` ambang performa, status Sheets. |
| GET | `/api/analytics/winning-hooks` | Koleksi referensi pola hook pemenang dari `data/state/winning_hooks.json`. |
| DELETE | `/api/analytics/winning-hooks/:hookId` | Hapus referensi winning hook (`id`/`job_id`) dan bersihkan tautan `winning_hook_id` pada job. |
| POST | `/api/analytics/:jobId/evaluate` | Body `{ milestone?, views?, likes?, comments?, clicks?, status_performa?, note? }`. Simpan evaluasi H+1/H+3/H+7 ke `queue.db.json` + Sheets `PerformanceReview`/fallback. |
| POST | `/api/analytics/:jobId/mark-winning` | Body `{ milestone? }`. Tandai `WINNER` lalu ekstrak pola hook + struktur naskah ke `data/state/winning_hooks.json`. |
| GET | `/api/publish/ready` | Antrean Modul 3: `ready` (EDITED), `scheduled` (SCHEDULED), `posted` (POSTED/PUBLISHED), `config`, `platforms`, `counts`, `sheets`. |
| POST | `/api/publish/:jobId/schedule` | Body `{ scheduleAt?, platforms?, accountId?, note? }`. Tanpa `scheduleAt` → slot otomatis (jam tayang / catch-up). Status → `SCHEDULED`. |
| POST | `/api/publish/:jobId/mark-posted` | Body `{ publishUrl?, platformVideoId?, platforms?, publishedAt?, note? }`. Status → `POSTED`; tercatat di `queue.db.json` + Sheets/fallback. |
| POST | `/api/publish/:jobId/open-folder` | Buka Windows Explorer dan sorot `final/ready_to_upload.mp4` (path dari state job, bukan input klien). |
| GET | `/api/publish` | Legacy: ringkasan publish dari Sheets/lokal (`edited`, `scheduled`, `published`). |
| POST | `/api/publish/plan` | Legacy: jadwalkan item `EDITED` berjeda. |
| POST | `/api/publish/:id/published` | Legacy: tandai `PUBLISHED` manual. |
| GET | `/api/settings` | Status integrasi, encoder GPU (probe `h264_nvenc` + fallback), ruang Drive C & D, preset ElevenLabs, jadwal, paths. `?probe=1` memaksa uji ulang encoder. |
| POST | `/api/settings/probe-encoder` | Uji ulang encoder (`h264_nvenc`, `libx264`). |
| PUT | `/api/settings/elevenlabs` | Body `{ voiceId?, stability?, similarityBoost?, style?, useSpeakerBoost?, modelId? }` (alias `voice_id`, `similarity_boost`, `use_speaker_boost`, `model_id`). Tulis atomik ke `config/presets.json`. |

### Kode error penting Modul 3 & Settings

| Kode | HTTP | Arti |
| --- | --- | --- |
| `JOB_NOT_FOUND` | 404 | Job tidak ada di `queue.db.json`. |
| `INVALID_JOB_STATUS` | 409 | Status tidak cocok (mis. menjadwalkan job `POSTED`, atau `mark-posted` pada job `DOWNLOADED`). |
| `FINAL_VIDEO_NOT_FOUND` | 422 | `final_video_path` kosong / file tidak ada di disk. |
| `INVALID_SCHEDULE_AT` | 400 | `scheduleAt` tidak valid atau bukan di masa depan. |
| `PLATFORMS_REQUIRED` | 400 | Array platform kosong eksplisit. |
| `INVALID_PLATFORM` | 400 | Platform tidak dikenal (daftar tersedia disertakan di `details`). |
| `INVALID_PUBLISH_URL` / `INVALID_PUBLISHED_AT` | 400 | URL bukan http/https atau tanggal tidak valid. |
| `UNSAFE_PATH` / `MEDIA_NOT_FOUND` / `MEDIA_PATH_REQUIRED` | 403/404/400 | Path media di luar `media/asset`, file hilang, atau parameter kosong. |
| `INVALID_VOICE_ID` / `INVALID_PRESET_VALUE` / `INVALID_MODEL_ID` / `EMPTY_PRESET_UPDATE` | 400 | Validasi input editor preset ElevenLabs. |
| `FOLDER_OPEN_FAILED` | 500 | Gagal memanggil file manager (mis. `explorer.exe`). |
| `INVALID_MILESTONE` / `INVALID_EVALUATION_VALUE` / `INVALID_PERFORMANCE_STATUS` / `EVALUATION_METRICS_REQUIRED` / `EVALUATION_REQUIRED` | 400 | Validasi input evaluasi H+1/H+3/H+7 dan syarat mark-winning. |
| `WINNING_HOOK_NOT_FOUND` / `INVALID_HOOK_ID` | 404/400 | Referensi winning hook tidak ditemukan / id kosong. |

## Struktur folder

```text
.
├─ .env / .env.example / .gitignore / .npmrc
├─ package.json                  # workspaces: apps/api, apps/web + script dev/build/test
├─ start-suite.bat               # launcher sekali klik: API :4000 + Web :5173 + buka browser
├─ bin/yt-dlp.exe                # portable, di-ignore Git
├─ config/
│  ├─ presets.json               # preset script, elevenlabs, transform, audio, subtitle, encoder
│  ├─ schedule.json              # jam tayang + catch-up anti-spam (15-30 menit) + platform
│  ├─ accounts.example.json      # template mapping akun & niche
│  └─ (google-service-account.json / cookies.txt milik user, di-ignore)
├─ media/asset/                  # hasil scrape & render (Drive D)
├─ data/{temp,cache,state}/      # temp, cache npm/yt-dlp, queue.db.json, sheets_fallback.json, performance_fallback.json, winning_hooks.json & log
├─ apps/api/src/
│  ├─ index.js                   # entrypoint API; membuat app + mendaftarkan publishRoutes & analyticsRoutes
│  ├─ app.js                     # express app; createApp({ extraRouters })
│  ├─ config/env.js              # env + default port 4000, path preset/schedule
│  ├─ utils/{binaries,captions,errors,logger,media,pathSanitizer,paths,process,sanitize}.js
│  ├─ services/{events,stateStore,sheets,ytdlp,scraper,ffmpeg,renderQueue,gemini,elevenlabs,producer,publisher,scheduler,settings,evaluator}.js
│  └─ routes/{system,events,jobs,media,scrape,produce,publish,settings,analytics}.js
├─ apps/web/src/
│  ├─ App.jsx                    # shell 5 tab + koneksi SSE tunggal + manajemen toast
│  ├─ styles.css                 # CSS modern responsif (card grid, terminal dock)
│  ├─ pages/{ScrapeStudio,ProductionStudio,PublishStudio,SettingsStudio,AnalyticsStudio}.jsx
│  ├─ components/{Icons,StatusPill,ToastStack,TerminalLog,ActivityFeed}.jsx
│  └─ lib/{api,format,clipboard}.js
└─ scripts/
   ├─ check-binaries.ps1 / .bat
   ├─ cleanup-temp.ps1           # pembersih aman data/temp/ (Drive D)
   └─ backup-sheets-schema.json  # skema ContentQueue, ScrapeDocumentation, PerformanceReview
```

## Catatan teknis

### Modul 1 (Scrape)

- `services/ytdlp.js` menjalankan `bin/yt-dlp.exe` via `child_process.spawn` (argumen array, `shell: false`), mengalirkan stdout/stderr per baris menjadi event SSE `scrape.log` + `scrape.progress`, dan memakai antrean global maksimal 2 slot.
- Metadata mentah disimpan sebagai `raw/info.json`; `metadata.json` di root job menyimpan ringkasan + raw info. Field penting: `platform`, `title/original_title/custom_title`, `caption_src`, `likes`, `comments`, `views`.
- `utils/pathSanitizer.js` membuang emoji & karakter ilegal Windows, membatasi nama folder maksimal 60 karakter, dan membuat `raw/`, `assets/`, `final/` otomatis. `relative_path` memakai separator `/` relatif terhadap root proyek; `local_path` absolut di Drive D.
- Jika `customTitle` tidak diisi, judul asli video dipakai sebagai `custom_title` dan nama folder. Scrape ulang video yang sama memperbarui job & baris dokumentasi yang sama (upsert berdasarkan `job_id`).

### Modul 2 (Produksi)

- **Status flow:** `DOWNLOADED` → (script) → `SCRIPT_READY` → (voiceover, status tetap `SCRIPT_READY` + `voiceover_path`) → (render) → `EDITED`. Setiap langkah menulis `data/state/queue.db.json` (+ mirror `jobs.json`) lalu sinkron ke Google Sheets `ContentQueue` & `ScrapeDocumentation` (atau fallback lokal).
- **Preset terpisah** di `config/presets.json`: `script`, `elevenlabs`, `transform`, `subtitle`, `audio`, `encoding`, `encoders`, `video`, `container`, `processing`, `output`. `loadPreset()` membaca file di setiap pemanggilan sehingga edit dari tab Settings langsung berlaku untuk voiceover berikutnya.
- **Gemini** memakai `@google/generative-ai`; respons `{ script_text, segments }` divalidasi; JSON tidak valid di-retry maksimal 2 kali (total 3 percobaan). Artefak: `assets/naskah.txt`, `assets/script.json`, `assets/captions.ass`, `assets/captions.srt`.
- **ElevenLabs** memakai `POST {apiBaseUrl}/text-to-speech/{voice_id}`; error auth/quota tidak di-retry, sedangkan network/429/5xx di-retry maks 2x.
- **FFmpeg** menerima `jobDir` sebagai `cwd` dan argumen relatif; progress `-progress pipe:1` menjadi event SSE `render.progress`, `render.encoder.probe`, `render.attempt`, `produce.log`, `produce.step`. Jika `assets/bgm.mp3` ada di folder job, BGM otomatis di-mix (volume 0.12). Hanya 1 render aktif; probe encoder di-cache per proses.

### Modul 3 (Publish & Scheduler)

- **Sumber kebenaran:** `data/state/queue.db.json` (`stateStore`). Setiap perubahan status disinkronkan ke `ContentQueue` + `ScrapeDocumentation` (atau `data/state/sheets_fallback.json`).
- **Status:** `EDITED` → (schedule) → `SCHEDULED` → (mark-posted) → `POSTED`. `POSTED` dan `PUBLISHED` (legacy) sama-sama dihitung sebagai sudah terbit.
- **Scheduler (`services/scheduler.js`):** perhitungan zona waktu memakai `Intl.DateTimeFormat` (tidak bergantung zona waktu mesin). Algoritma: (1) lanjutkan catch-up run aktif dengan jeda acak `minGap..maxGap` selama slot berikutnya masih `minGap` sebelum jam tayang pilihan; (2) mulai catch-up baru bila jarak ke jam tayang & slot bebas > trigger; (3) selain itu pakai jam tayang pilihan berikutnya yang belum terpakai dan berjarak ≥ `minGap` dari jadwal terakhir. Fungsi murni `computeNextScheduleSlot({ config, now, jobs, random, runIdFactory })` diuji dengan waktu & random tetap.
- **Paket konten 1-klik:** frontend menyalin `JUDUL`, `NASKAH / CAPTION` (+ `SUMBER`) ke clipboard, lalu memanggil `POST /api/publish/:jobId/open-folder` yang menjalankan `explorer.exe /select,"<final>"` (argumen array, path dari state job).
- **Upload otomatis platform belum diaktifkan** — publikasi tetap manual (keranjang kuning/upload langsung).

### Dashboard Web

- Dibangun dengan **React 19 + Vite 8** dan CSS modern (token warna, grid adaptif, `overflow-wrap:anywhere` untuk path panjang). Tidak ada dependensi UI tambahan; `npm install` tetap memakai cache Drive D.
- `App.jsx` memegang satu koneksi `EventSource('/api/events')`: event `hello` mengisi ulang buffer log, event `suite` menambah baris dan memicu refresh data (debounce 380ms) untuk event `job.*`, `scrape.*`, `produce.*`, `publish.*`, `settings.updated`.
- `TerminalLog.jsx` memetakan event menjadi baris berlabel sumber (`YT-DLP`, `GEMINI`, `ELEVENLABS`, `FFMPEG`, `PUBLISH`, `SHEETS`, `QUEUE`, `SETTINGS`) dengan pewarnaan level; tersedia auto-scroll, salin, bersihkan, dan buka/tutup dock. Default terbuka di layar ≥ 1024px, tertutup di mobile.
- `ProductionStudio.jsx` menyinkronkan draft naskah tanpa menimpa ketikan yang belum disimpan; aksi yang sedang berjalan menampilkan banner dan memicu refresh daftar job setelah selesai.
- `PublishStudio.jsx` memuat ulang `/api/publish/ready` setiap `refreshTick` / setelah aksi; tiap kartu menyimpan pilihan platform & jadwal manual sendiri.
- `SettingsStudio.jsx` memuat `/api/settings` saat tab dibuka, tidak ter-reset oleh event SSE agar editan preset tidak hilang; simpan via `PUT /api/settings/elevenlabs`.

## Hasil pengujian Bagian 5 (Guardrail Analytics & Review Loop)

- `npm test` → **42 pass, 0 fail** (36 test Fase 2–4 + 5 test `apps/api/test/fase5.test.js` + 1 test alur baru metadata 4 platform & edit manual: klasifikasi `WINNER`/`AVERAGE`/`FLOP` + jadwal H+1/H+3/H+7 + ekstraksi hook/struktur; skema tab `PerformanceReview` + pemetaan baris; alur HTTP `evaluate` H+1/H+3 → `queue.db.json` + `performance_fallback.json` → `mark-winning` → `winning_hooks.json` → prompt & request Gemini memuat referensi; validasi job non-POSTED, milestone kosong, dan job POSTED baru belum masuk jendela H+1; fallback otomatis model Gemini retired HTTP 404 → `gemini-3.5-flash-lite`; fallback voice library ElevenLabs HTTP 402 → premade voice untuk akun gratis; metadata AI 4 platform + edit manual tanpa voiceover; integrasi `produceJob` metadata → render FFmpeg tanpa voiceover).
- `npm --workspace=apps/web run build` → sukses (Vite 8, ±543 ms; `dist/index.html`, CSS ±49.6 KB, JS ±325.4 KB).
- Runtime API (`127.0.0.1:4000`) + Web (`127.0.0.1:5173`) setelah restart: `/api/health`, `/api/status` (`capabilities.analytics`), `/api/analytics`, `/api/analytics/winning-hooks`, `/api/publish/ready`, proxy `/api/analytics` via 5173, dan modul `AnalyticsStudio.jsx` merespons **200**; log API bersih tanpa error.
- `scripts/cleanup-temp.ps1 -DryRun -MinAgeMinutes 0` → guardrail path lolos, ringkasan kandidat file `data/temp` ditampilkan tanpa menghapus.
- Detail lengkap: [`docs/FASE-5-GUARDRAIL-ANALYTICS.md`](docs/FASE-5-GUARDRAIL-ANALYTICS.md).

## Hasil pengujian Fase 4

- `npm test` → **35 pass, 0 fail** (27 test lama + 8 test `apps/api/test/fase4.test.js`: konfigurasi schedule/accounts, catch-up + gap 15–30 menit + fallback jam tayang, normalisasi platform, validasi & update preset ElevenLabs, keamanan path media, alur HTTP `ready → schedule → mark-posted` dengan verifikasi `queue.db.json` + `sheets_fallback.json` + Range 206 + traversal 403, serta `/api/settings` + update ElevenLabs).
- `npm --workspace=apps/web run build` → sukses (Vite 8, ±146 ms; `dist/index.html`, CSS ±45 KB, JS ±305 KB).
- `npm install` dijalankan di `apps/web` → `up to date`, log & cache berada di `data/cache/npm` (Drive D), bukan cache default Drive C.
- Uji runtime `start-suite.bat` → API di `127.0.0.1:4000`, Web di `127.0.0.1:5173`; `/api/health`, `/api/status`, `/api/publish/ready`, `/api/settings`, `/api/jobs`, Proxy `/api/media` (206 Partial Content), dan SSE melalui proxy semuanya merespons.
- Smoke test browser headless (Chrome CDP, 1440×1100 & 390×844): keempat tab tampil, SSE tersambung, Terminal Log terisi event probe encoder, **0 exception / 0 console error**, dan **tidak ada overflow horizontal** di desktop maupun mobile.
