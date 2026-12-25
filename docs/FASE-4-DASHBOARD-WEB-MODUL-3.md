# Dokumentasi Fase 4 — Dashboard Web Real-Time & Kerangka Modul 3 (Publish & Scheduler)

| Atribut | Nilai |
| --- | --- |
| Proyek | Affiliate Clipper Suite |
| Root | `D:\NURROKHIM STL\PROJECT\SYS_SCARP & PUBLISH` |
| Tanggal | 25 Desember 2026 |
| Status | Selesai & terverifikasi (35 test API lulus, build web sukses, smoke test browser headless lulus) |
| Dokumen terkait | [`README.md`](../README.md), [`docs/README.md`](./README.md), [`FASE-3-MODUL-2-PRODUKSI.md`](./FASE-3-MODUL-2-PRODUKSI.md) |

---

## 1. Ringkasan

Fase 4 (tahap akhir) menambahkan:

1. **Dashboard Web Real-Time** di `apps/web` (React 19 + Vite 8 + CSS modern) dengan **empat ruang kerja modular independen**:
   - Tab 1 — **Scrape Studio** (Modul 1)
   - Tab 2 — **Production Studio** (Modul 2)
   - Tab 3 — **Publish & Scheduler** (Modul 3, siap pakai)
   - Tab 4 — **Settings & Status** (integrasi, encoder GPU, Drive C/D, editor preset ElevenLabs)
   - **Terminal Log Real-Time** di bagian bawah semua tab, terhubung ke `GET /api/events` (SSE).
2. **Streaming media lokal** di API (`GET /api/media/...`, `/api/jobs/:id/video`, `/api/jobs/:id/voiceover`) dengan dukungan Range/206 dan proteksi path traversal.
3. **Kerangka Modul 3**: `config/schedule.json` (jam tayang + catch-up anti-spam jeda 15–30 menit), `config/accounts.example.json`, layanan `scheduler.js` + `publisher.js`, dan endpoint `publish.js` yang didaftarkan di `apps/api/src/index.js`.
4. **Settings & System Status**: `GET /api/settings`, `POST /api/settings/probe-encoder`, `PUT /api/settings/elevenlabs` (tulis atomik ke `config/presets.json`).
5. **Launcher sekali klik** `start-suite.bat` di root: menjalankan API di port **4000** dan Web di port **5173**, lalu membuka browser ke `http://localhost:5173`.

Port API berubah dari `3001` (Fase 3) menjadi **`4000`** di `.env`, `.env.example`, default `env.js`, proxy Vite, dan launcher.

---

## 2. File Baru & Diubah

### Backend (`apps/api`)

| File | Status | Isi |
| --- | --- | --- |
| `config/schedule.json` | Baru | `enabled`, `timezone: Asia/Jakarta`, `timeSlots: [07:00, 11:30, 16:30, 20:00]`, `activeDays`, `minLeadMinutes: 2`, `catchUp { enabled, minGapMinutes: 15, maxGapMinutes: 30, startDelayMinutes: 5, triggerIfNextSlotFartherThanMinutes: 60, maxItemsPerWindow: 4 }`, `defaultPlatforms`, katalog `platforms` (`tiktok_affiliate`, `ig_reels`, `youtube_shorts`, `fb_pro`). |
| `config/accounts.example.json` | Baru | Template mapping akun & niche: `id`, `label`, `enabled`, `niche`, `language`, `defaultPlatforms`, `scheduleProfile`, `presetVoiceId`, detail `platforms`. |
| `src/services/scheduler.js` | Baru | `loadScheduleConfig()`, `normalizePlatforms()`, `computeNextScheduleSlot()`, `normalizeTimeSlot()`, katalog default & alias platform. Perhitungan zona waktu memakai `Intl.DateTimeFormat` (tidak bergantung zona waktu mesin). |
| `src/services/publisher.js` | Diperluas | `getReadyQueue()`, `scheduleJob()`, `markJobPosted()`, `openFinalFolder()`, helper `syncJobEverywhere()` (ContentQueue + ScrapeDocumentation/fallback), validasi final video/platform/URL/jadwal; fungsi legacy Fase 3 dipertahankan. |
| `src/routes/publish.js` | Diperluas | `GET /publish/ready`, `POST /publish/:jobId/schedule`, `POST /publish/:jobId/mark-posted`, `POST /publish/:jobId/open-folder` + route legacy. |
| `src/utils/media.js` | Baru | `sanitizeMediaRelative()`, `resolveMediaFile()`, `sendMediaFile()`, `mimeForFile()`. |
| `src/routes/media.js` | Baru | `GET /media` (`?path=`), `GET /media/*` (regex), `GET /jobs/:id/video`, `GET /jobs/:id/voiceover`. Range/206 via `res.sendFile`. |
| `src/routes/jobs.js` | Diubah | Route video dipindahkan ke `media.js`; route daftar/detail job tidak berubah. |
| `src/services/settings.js` | Baru | `getSettingsSnapshot()`, `getEncoderStatus()`, `getDiskSpaces()` (`fs.statfsSync`), `getElevenLabsConfigView()`, `validateElevenLabsPatch()`, `updateElevenLabsPreset()` (tulis atomik `tmp` → `rename`). |
| `src/routes/settings.js` | Baru | `GET /settings[?probe=1]`, `POST /settings/probe-encoder`, `PUT /settings/elevenlabs`. |
| `src/routes/index.js` | Diubah | Mendaftarkan `mediaRoutes` & `settingsRoutes`; `publishRoutes` tidak lagi di sini (didaftarkan di `index.js`). |
| `src/app.js` | Diubah | `createApp({ extraRouters = [] })` memasang router tambahan sebelum handler 404. |
| `src/index.js` | Diubah | `import publishRoutes from './routes/publish.js'` → `createApp({ extraRouters: [publishRoutes] })`; log startup menampilkan ringkasan scheduler & endpoint baru. |
| `src/config/env.js` | Diubah | Default `apiPort` 4000; `presetPath` dapat dioverride `PRESETS_PATH`; tambah `scheduleConfigPath` (`SCHEDULE_CONFIG_PATH`, default `config/schedule.json`) dan `accountsExamplePath`. |
| `scripts/backup-sheets-schema.json` | Diubah | Status `POSTED` ditambahkan ke `statusFlow` dan enum `ContentQueue`/`ScrapeDocumentation`; jumlah kolom tetap 30/15. |
| `test/fase4.test.js` | Baru | 8 test Fase 4 (lihat bagian 9). |

### Frontend (`apps/web`)

| File | Status | Isi |
| --- | --- | --- |
| `src/App.jsx` | Ditulis ulang | Shell sidebar + 4 tab, koneksi SSE tunggal (`hello`/`suite`), debounce refresh data, toast, status ringkasan antrean, state buka/tutup Terminal Log. |
| `src/styles.css` | Ditulis ulang | CSS modern bersih: token warna, grid adaptif, card grid, form, terminal dock fixed, responsive breakpoint 1280/1080/900/700/520px. |
| `src/pages/ScrapeStudio.jsx` | Ditulis ulang | Textarea URL multi-baris + deteksi jumlah URL + Custom Title + cookies opsional; `POST /api/scrape`; ringkasan hasil; kartu hasil scrape terbaru dengan status/platform/path Drive D & filter status. |
| `src/pages/ProductionStudio.jsx` | Ditulis ulang | Antrean `DOWNLOADED`/`SCRIPT_READY`/`EDITED`/`FAILED`; tombol Generate Naskah AI, Simpan Editan, Generate Voiceover, Render GPU NVENC, Produksi Otomatis Penuh; editor naskah dengan hitung kata & estimasi durasi; pemutar audio voiceover; step tracker; video player HTML5 preview final. |
| `src/pages/PublishStudio.jsx` | Ditulis ulang | Statistik `EDITED`/`SCHEDULED`/`POSTED`; info aturan jadwal; kartu siap tayang & terjadwal dengan checkbox 4 platform, **Salin Paket Konten (1-Klik)**, **Buka Folder**, input jadwal manual (kosong = otomatis), **Jadwalkan / Jadwalkan Ulang**, input URL/ID opsional, **Tandai Posted**; riwayat Posted. |
| `src/pages/SettingsStudio.jsx` | Baru | Kartu status Gemini/ElevenLabs/Sheets/yt-dlp/FFmpeg/FFprobe; status encoder GPU + tombol uji ulang; ruang Drive C & D dengan meter; editor preset ElevenLabs; ringkasan `schedule.json` + paths. |
| `src/components/TerminalLog.jsx` | Baru | Dock terminal: baris log berlabel sumber & level, auto-scroll, salin, bersihkan, toggle buka/tutup, indikator SSE. |
| `src/components/Icons.jsx` | Diperluas | Ikon tambahan (settings, terminal, copy, clipboard, send, cpu, hardDrive, mic, volume, folderOpen, upload, rocket, save, dll). |
| `src/components/ToastStack.jsx` | Diperbarui | Ikon per tone (`success`/`error`/`info`). |
| `src/lib/api.js` | Diperbarui | Tambah `patch` & `put`, `payload` pada `ApiError`, pesan koneksi menyebut port 4000. |
| `src/lib/format.js` | Diperluas | Status `POSTED`, label platform, `buildContentPackage()`, `terminalLineFromEvent()`, `formatCompact()`, `formatTime()`, `platformsLabel()`, dll. |
| `src/lib/clipboard.js` | Baru | `copyText()` dengan fallback `execCommand('copy')`. |
| `index.html` | Diperbarui | Judul & deskripsi dashboard. |
| `vite.config.js` | Diperbarui | Proxy `/api` → `http://127.0.0.1:4000`; host `127.0.0.1:5173`; `strictPort`. |
| `src/components/ActivityFeed.jsx` | Tidak dipakai lagi di UI | Komponen lama dipertahankan (tidak diimpor); log real-time kini oleh `TerminalLog.jsx`. |

### Root & dokumentasi

| File | Status | Isi |
| --- | --- | --- |
| `start-suite.bat` | Baru | Launcher Windows (CRLF): set `API_PORT=4000`, `TEMP/TMP` Drive D, cek Node & dependensi, jalankan dua jendela `cmd /k` (API `npm run start -w @affiliate-clipper/api`, Web `npm run dev -w @affiliate-clipper/web`), tunggu port 5173 via PowerShell, buka `http://localhost:5173`. |
| `.env` / `.env.example` | Diubah | `API_PORT=4000`. |
| `README.md`, `docs/README.md`, `docs/FASE-3-MODUL-2-PRODUKSI.md` | Diperbarui | Status Fase 4, port 4000, endpoint baru, cara menjalankan, struktur folder. |

Tidak ada paket npm baru yang ditambahkan; `package-lock.json` tidak berubah.

---

## 3. Backend — Detail Implementasi

### 3.1 Scheduler & catch-up anti-spam (`services/scheduler.js`)

`computeNextScheduleSlot({ config, now, jobs, random, runIdFactory })` mengembalikan:

```json
{
  "scheduleAt": "2026-12-25T02:05:00.000Z",
  "mode": "catch-up",
  "runId": "cu-xxxxxxxx",
  "gapMinutes": null,
  "nextPreferredAt": "2026-12-25T04:30:00.000Z",
  "reason": "Catch-up setelah idle: mulai 09.05 (5 menit dari sekarang), jeda antar-unggah 15-30 menit, maksimal 4 item sebelum jam tayang 11.30."
}
```

Urutan keputusan:

1. **Lanjutkan catch-up run aktif** — job `SCHEDULED` mendatang dengan `schedule_mode = 'catch-up'` dan `schedule_run_id` yang jadwalnya masih sebelum jam tayang pilihan berikutnya. Slot baru = `max(slot terakhir, jadwal terakhir) + gap acak 15–30 menit`; diterima bila masih `minGap` sebelum jam tayang pilihan dan jumlah item dalam run < `maxItemsPerWindow` (4).
2. **Mulai catch-up run baru** — bila jarak ke jam tayang pilihan berikutnya **dan** ke slot bebas berikutnya > `triggerIfNextSlotFartherThanMinutes` (60 menit). Slot pertama = `now + startDelayMinutes` (5 menit), atau setelah jadwal terakhir + gap bila ada. Berikan `runId` baru.
3. **Jam tayang pilihan** — slot berikutnya dari `timeSlots` pada hari aktif, belum terpakai, > `now + minLeadMinutes`, dan berjarak ≥ `minGapMinutes` dari jadwal terakhir.

Semua slot dibulatkan ke menit penuh. Mode `manual` dipakai bila pengguna mengirim `scheduleAt` eksplisit.

Contoh (25 Des 2026, WIB): mulai 09:00 → catch-up 09:05; item berikutnya 09:20–09:35, 09:35–10:05, 10:05–10:35; item ke-5 → 11:30 (jam tayang); item ke-6 → 16:30. Pukul 11:00 (30 menit sebelum slot) → langsung 11:30.

### 3.2 Publish API (`services/publisher.js`, `routes/publish.js`)

- **`GET /api/publish/ready`** → `{ ok, source: 'queue.db.json', sheets, config, platforms, ready, scheduled, posted, counts, warnings, automatedUpload: false }`.
  - `ready`: status `EDITED`, urut `rendered_at/updated_at`.
  - `scheduled`: status `SCHEDULED`, urut `schedule_at` terdekat.
  - `posted`: status `POSTED` atau `PUBLISHED`, urut terbaru (maks 100).
- **`POST /api/publish/:jobId/schedule`** — body `{ scheduleAt?, platforms?, platformTargets?, accountId?, note? }`.
  - Hanya status `EDITED`/`SCHEDULED`; final video wajib ada di disk & di dalam `media/asset`.
  - `platforms` kosong eksplisit → `400 PLATFORMS_REQUIRED`; alias (`tiktok`, `IG Reels`, `yt`, `facebook`, dll.) dinormalisasi; tidak dikenal → `400 INVALID_PLATFORM`.
  - `scheduleAt` tidak valid / bukan masa depan → `400 INVALID_SCHEDULE_AT`.
  - Field yang disimpan: `status: 'SCHEDULED'`, `schedule_at`, `schedule_mode`, `schedule_run_id`, `schedule_gap_minutes`, `schedule_reason`, `schedule_set_at`, `schedule_account_id`, `target_platforms`, `last_error: ''`.
  - Sinkron ke `queue.db.json`, mirror `jobs.json`, `ContentQueue` (atau fallback), `ScrapeDocumentation` (15 kolom / fallback). Event `publish.scheduled`.
- **`POST /api/publish/:jobId/mark-posted`** — body `{ publishUrl?, platformVideoId?, platforms?, platformTargets?, publishedAt?, note? }`.
  - Hanya `EDITED`/`SCHEDULED`/`POSTED`/`PUBLISHED`.
  - URL harus http/https; `publishedAt` default sekarang.
  - Field: `status: 'POSTED'`, `published_at`, `posted_at`, `publish_url`, `platform_video_id`, `target_platforms`, `publish_attempts + 1`.
  - Event `publish.posted`. `POSTED` dan `PUBLISHED` (legacy) dihitung sebagai terbit.
- **`POST /api/publish/:jobId/open-folder`** — memvalidasi job & file final, lalu `spawn('explorer.exe', ['/select,"<path>"'], { detached: true, windowsVerbatimArguments: true })` di Windows (`open -R` macOS, `xdg-open` Linux). Event `publish.folder.opened`. Path tidak pernah berasal dari input klien.
- **Legacy**: `GET /api/publish`, `POST /api/publish/plan`, `POST /api/publish/:id/published` (status `PUBLISHED`) tetap tersedia; `getPublishOverview` kini juga menghitung `POSTED`.

### 3.3 Streaming media (`utils/media.js`, `routes/media.js`)

| Endpoint | Keterangan |
| --- | --- |
| `GET /api/jobs/:id/video` | `final/ready_to_upload.mp4` untuk status `EDITED`/`SCHEDULED`/`POSTED`/`PUBLISHED`. |
| `GET /api/jobs/:id/voiceover` | `assets/voiceover.mp3` bila `voiceover_path` ada. |
| `GET /api/media?path=<relatif>` | File apa pun di `media/asset` (mis. `sesi(25.12.2026)/Judul/raw/source.mp4`). |
| `GET /api/media/<relatif>` | Sama, path di URL. Prefix `media/asset/` atau `media/` otomatis di-strip; backslash diterima. |

- `sanitizeMediaRelative()` menolak null byte, `..`, titik dua drive (`C:`), dan karakter ilegal (`<>"|?*`) → `403 UNSAFE_PATH`.
- Resolusi absolut diverifikasi `isPathInside(absolute, MEDIA_BASE_DIR)`.
- `sendMediaFile()` memakai `res.sendFile` dengan `Accept-Ranges: bytes`, `Cache-Control: no-store`, `Content-Disposition: inline`, serta MIME sesuai ekstensi (`video/mp4`, `audio/mpeg`, `text/plain` untuk `.ass`/`.srt`, dll.). Range menghasilkan `206 Partial Content` + `Content-Range`.

### 3.4 Settings (`services/settings.js`, `routes/settings.js`)

`GET /api/settings` (opsional `?probe=1` / `probe=true` untuk memaksa uji ulang encoder):

```json
{
  "ok": true,
  "integrations": {
    "gemini": { "configured": false, "model": "gemini-3.5-flash-lite" },
    "elevenlabs": { "configured": false, "voiceId": null, "modelId": "eleven_multilingual_v2" },
    "sheets": { "configured": false, "reason": "...", "spreadsheetIdSet": false, "credentialsPath": "...", "credentialsExist": false },
    "ytdlp": { "available": true, "path": "...\\bin\\yt-dlp.exe" },
    "ffmpeg": { "available": true, "path": "..." },
    "ffprobe": { "available": true, "path": "..." }
  },
  "encoder": {
    "preferred": "h264_nvenc", "fallback": "libx264", "configuredPrimary": "h264_nvenc",
    "probes": [{ "encoder": "h264_nvenc", "available": true, "durationMs": 1196, "checkedAt": "..." }, { "encoder": "libx264", "available": true, "durationMs": 87 }],
    "available": ["h264_nvenc", "libx264"], "activeEncoder": "h264_nvenc", "nvencAvailable": true, "checkedAt": "..."
  },
  "disks": [{ "drive": "C:", "ok": true, "totalBytes": 0, "freeBytes": 0, "usedBytes": 0, "usedPercent": 0, "freePercent": 0 }, { "drive": "D:", "..." : "..." }],
  "elevenlabs": { "voiceId": "", "envVoiceId": "", "effectiveVoiceId": "", "effectiveVoiceSource": "auto", "modelId": "eleven_multilingual_v2", "outputFormat": "mp3_44100_128", "stability": 0.5, "similarityBoost": 0.75, "style": 0.2, "useSpeakerBoost": true, "maxRetries": 2, "timeoutMs": 180000 },
  "preset": { "valid": true, "profile": "vertical-1080x1920", "width": 1080, "height": 1920, "fps": 30, "preferred": "h264_nvenc", "fallback": "libx264", "scriptModel": "gemini-3.5-flash-lite" },
  "schedule": { "version": 1, "enabled": true, "timezone": "Asia/Jakarta", "timeSlots": ["07:00", "11:30", "16:30", "20:00"], "activeDays": ["..."], "minLeadMinutes": 2, "catchUp": { "..." : "..." }, "defaultPlatforms": ["..."], "platforms": ["..."] },
  "jobs": { "total": 1, "counts": { "DOWNLOADED": 1 } },
  "paths": { "projectRoot": "...", "mediaBaseDir": "...", "tempDir": "...", "stateDir": "...", "presetPath": "...", "scheduleConfigPath": "...", "accountsExamplePath": "...", "accountsExampleExists": true },
  "warnings": []
}
```

- **`GET /api/settings` tidak pernah mengirim nilai API key.** Hanya boolean `configured`, nama model, dan path file.
- **`POST /api/settings/probe-encoder`** → `{ ok: true, encoder: {...} }` dengan `force: true`.
- **`PUT /api/settings/elevenlabs`** — field yang diterima: `voiceId`/`voice_id` (string `[A-Za-z0-9_-]{0,64}`, kosong = otomatis), `stability`, `similarityBoost`/`similarity_boost`, `style` (angka 0–1), `useSpeakerBoost`/`use_speaker_boost` (boolean), `modelId`/`model_id` (`[A-Za-z0-9_.-]{1,64}`). Validasi gagal → `400`; tanpa field → `400 EMPTY_PRESET_UPDATE`. Penulisan atomik (`tmp` + `rename`), field preset lain dipertahankan. Karena `loadPreset()` membaca file di setiap pemanggilan, perubahan **langsung berlaku untuk voiceover berikutnya tanpa restart API**. Event `settings.updated`.
- **Disk:** `fs.statfsSync('C:\\')` dan `('D:\\')`; `totalBytes = bsize × blocks`, `freeBytes = bsize × bavail`, `usedBytes = total − free`; error per drive ditangkap sebagai `{ ok: false, error }`.

---

## 4. Frontend — Empat Ruang Kerja & Terminal Log

### 4.1 Arsitektur

- `App.jsx` membuat **satu** `EventSource('/api/events')`. Handler `hello` mengisi buffer event (maks 400), handler `suite` menambah event dan memicu refresh data (debounce 380ms) untuk tipe `job.created`, `job.updated`, `scrape.completed`, `scrape.failed`, `produce.*`, `publish.scheduled`, `publish.posted`, `publish.published`, `settings.updated`.
- Data inti (`/api/status`, `/api/jobs`) dipegang `App` dan diteruskan ke tab Scrape & Production; `PublishStudio` memuat `/api/publish/ready` setiap `refreshTick`; `SettingsStudio` memuat `/api/settings` saat tab dibuka dan tidak di-reset oleh event SSE agar editan preset tidak hilang.
- `api.js` menyediakan `get/post/patch/put`; error jaringan menyebut port 4000.

### 4.2 Tab 1 — Scrape Studio

- Textarea URL (satu per baris), deteksi jumlah URL valid/tidak valid di sisi klien sebelum kirim, Custom Title opsional (berlaku sebagai nama folder/judul; untuk batch diberi akhiran unik oleh backend), Cookies yt-dlp opsional.
- **Mulai Scrape** → `POST /api/scrape { urls, customTitle?, cookiesPath? }`. URL gagal (pada mode batch) dikembalikan ke textarea agar mudah diulang.
- Panel hasil: ringkasan berhasil/gagal, daftar item sukses (judul, status, platform, kreator, path Drive D absolut + relatif, status dokumentasi Sheets/fallback), peringatan.
- **Hasil Scrape Terbaru**: filter status (Semua + status yang ada), card grid responsif (judul, platform, status pill, durasi, waktu, views/likes ringkas, path lokal Drive D dan path relatif), tampilkan 9 kartu pertama + tombol "Tampilkan semua".
- Strip info: status yt-dlp, Google Sheets, batas unduhan paralel/retry, folder media.

### 4.3 Tab 2 — Production Studio

- Antrean job `DOWNLOADED`, `SCRIPT_READY`, `EDITED`, `FAILED` dengan filter (`Semua`, `DOWNLOADED`, `SCRIPT_READY`, `EDITED`, `Gagal`) dan kartu pilihan yang menampilkan indikator Naskah/Voice/Final.
- Workspace job terpilih:
  - Input topik opsional untuk Gemini + tombol **Generate Naskah AI** (`POST /api/produce/:jobId/script`), **Generate Voiceover ElevenLabs** (`POST .../voiceover`), **Render Video (GPU NVENC)** (`POST .../render`), **Produksi Otomatis Penuh** (`POST .../all`). Tombol nonaktif dengan alasan jelas bila status tidak cocok, naskah/voiceover belum ada, atau API key/FFmpeg belum siap.
  - Step tracker 3 langkah (Naskah, Voiceover, Render) dari field job + aksi berjalan; banner busy; error inline; notifikasi toast.
  - **Editor Naskah & Subtitle**: textarea dengan jumlah kata & estimasi durasi (±2,5 kata/detik), tombol **Simpan Editan** (`PATCH /api/produce/:jobId/script { script_text }`), "Batalkan perubahan", indikator "Belum disimpan"/"Diedit manual". Draft tidak tertimpa refresh SSE saat pengguna sedang mengetik.
  - Pemutar audio voiceover (`/api/jobs/:id/voiceover`).
  - **Preview Video Final**: `<video controls playsinline>` dengan sumber `/api/jobs/:id/video?v=<updated_at>` (di-key ulang setelah render ulang), info encoder/1080×1920/subtitle, path final, tombol ke Publish & Scheduler.
- Setelah setiap aksi selesai/gagal, daftar job & status di-refresh.

### 4.4 Tab 3 — Publish & Scheduler

- Statistik: Siap Tayang (`EDITED`), Terjadwal (`SCHEDULED`), Sudah Posted (`POSTED`/`PUBLISHED`).
- Panel **Aturan Jadwal Otomatis** menampilkan `timeSlots`, catch-up (jeda 15–30 menit, maks 4 item, mulai +5 menit, trigger >60 menit), hari aktif, mode Sheets, dan catatan bahwa upload tetap manual.
- Kartu siap tayang (`EDITED`) dan terjadwal (`SCHEDULED`) berisi:
  - Checkbox platform: **TikTok Affiliate**, **IG Reels**, **YouTube Shorts**, **FB Pro** (default dari `target_platforms` job atau `defaultPlatforms` config).
  - **Salin Paket Konten (1-Klik)** → menyalin teks `JUDUL`, `NASKAH / CAPTION` (+ `SUMBER`) ke clipboard lalu memanggil `POST /api/publish/:jobId/open-folder` untuk membuka Explorer dan menyorot `final/ready_to_upload.mp4`.
  - **Buka Folder** (tanpa menyalin).
  - Input jadwal manual `datetime-local` (kosong = otomatis dari `config/schedule.json`) + **Jadwalkan** (`POST /api/publish/:jobId/schedule`); kartu terjadwal punya bagian "Ubah jadwal tayang" → **Jadwalkan Ulang**.
  - Bagian opsional URL publikasi & ID video + **Tandai Posted** (`POST /api/publish/:jobId/mark-posted`).
  - Error validasi (mis. tidak ada platform dipilih) tampil inline di kartu + toast.
- Bagian **Antrean Terjadwal** (kartu dengan chip jadwal, mode catch-up/manual/jam tayang, waktu relatif) dan **Riwayat Posted** (waktu, platform, link jika ada).

### 4.5 Tab 4 — Settings & Status

- 6 kartu integrasi: Gemini, ElevenLabs, Google Sheets, yt-dlp, FFmpeg, FFprobe (badge + detail + path).
- Encoder GPU: hero status `h264_nvenc` (tersedia/tidak + durasi probe/error), daftar probe per encoder, encoder aktif, fallback, waktu uji, tombol **Uji Ulang Encoder**.
- Storage: kartu Drive C & D dengan meter pemakaian, sisa GB, peringatan bila C < 5 GB atau pemakaian ≥ 88%.
- Editor ElevenLabs: `Voice ID` (kosong = otomatis; menampilkan voice efektif & sumbernya), `Model ElevenLabs`, slider `Stability`, `Similarity Boost`, `Style` (0–1), toggle `Use Speaker Boost`, tombol **Simpan Preset** / **Reset** + indikator perubahan belum disimpan. Validasi klien + server; tersimpan ke `config/presets.json`.
- Ringkasan `config/schedule.json`, path file jadwal, template akun, paths proyek, total job.

### 4.6 Terminal Log Real-Time

- `TerminalLog.jsx` memetakan event SSE ke baris `{ at, source, level, text }`:
  - `yt-dlp`: `scrape.log`, `scrape.progress`, `scrape.retry`, `scrape.request`, `scrape.started/completed/failed`.
  - `GEMINI`: `produce.log` stage `script`, `produce.step` script, `produce.script.ready`.
  - `ELEVENLABS`: stage `voiceover`, `produce.voiceover.ready`.
  - `FFMPEG`: stage `render`/`probe`/`captions`, `render.progress`, `render.attempt`, `render.encoder.probe`, `render.queued/started/finished`, `produce.render.ready`.
  - `PUBLISH`: `publish.scheduled`, `publish.posted`/`published`, `publish.folder.opened`.
  - `SHEETS`, `QUEUE`, `SETTINGS`, `PRODUCE`, `APP` untuk event terkait.
- Pewarnaan sumber & level (`error` merah, `warn` kuning, `success` hijau), timestamp `HH:mm:ss`, auto-scroll (dapat dimatikan), **Salin**, **Bersihkan**, toggle buka/tutup. Default terbuka pada lebar ≥ 1024px; pada mobile tertutup dan dapat diketuk untuk membuka.
- Saat dock terbuka, `main` mendapat padding bawah tambahan sehingga konten terakhir tetap bisa di-scroll ke atas dock.

### 4.7 Responsivitas

- ≥ 1280px: sidebar 256px, workspace produksi 2 kolom, publish grid 2 kartu, settings 2 kolom.
- ≤ 1080px: kolom samping workspace & `two-col` menumpuk.
- ≤ 900px: sidebar berubah menjadi header dengan nav grid 2×2 (tanpa scroll horizontal), terminal dock melebar penuh dengan margin 10px.
- ≤ 700px/520px: form 1 kolom, tombol aksi penuh, platform picker 1–2 kolom, label tombol terminal disembunyikan (ikon saja), pill SSE terminal disembunyikan (indikator SSE tetap di header halaman).
- Semua path panjang memakai `overflow-wrap:anywhere`; `html/body` `overflow-x:hidden`; hasil ukur smoke test: `scrollWidth − innerWidth ≤ 0` pada 1440px dan 390px untuk keempat tab.

---

## 5. `start-suite.bat`

Lokasi: root proyek. Isi ringkas:

1. `cd /d "%~dp0"` (aman untuk path mengandung spasi & `&`).
2. Set `API_HOST=127.0.0.1`, `API_PORT=4000`, `WEB_PORT=5173`, `TEMP/TMP/TMPDIR=%CD%\data\temp`.
3. Cek `node` di PATH; bila `node_modules\vite\bin\vite.js` belum ada → `npm install` (cache Drive D via `.npmrc`).
4. Peringatan bila port 4000/5173 sudah dipakai proses lain.
5. `start "Affiliate Clipper API (4000)" /D "%CD%" cmd /k "npm run start -w @affiliate-clipper/api"`.
6. `start "Affiliate Clipper Web (5173)" /D "%CD%" cmd /k "npm run dev -w @affiliate-clipper/web"`.
7. Menunggu port 5173 terbuka (loop `TcpClient` PowerShell, maks 30 detik) lalu `start "" "http://localhost:5173"`.
8. Jeda memakai `ping -n ... 127.0.0.1 >nul` (bekerja juga saat stdin dialihkan). File disimpan CRLF, ASCII.

Menghentikan layanan: tutup kedua jendela `cmd /k` (API & Web).

---

## 6. Perubahan Perilaku Penting

- **Port API 4000** (sebelumnya 3001). `.env` sudah diperbarui; `start-suite.bat`, proxy Vite, dan pesan error UI mengikuti.
- **Status baru `POSTED`** dari `mark-posted`; status legacy `PUBLISHED` tetap dikenali. UI menampilkan label "Posted" untuk keduanya.
- **Preview video** `/api/jobs/:id/video` kini mengizinkan status `SCHEDULED`, `POSTED`, `PUBLISHED`, `EDITED` dan memakai helper Range yang sama dengan `/api/media`.
- **`GET /api/settings`** melakukan probe encoder saat pertama dipanggil (h264_nvenc ±1,1–1,3 detik, libx264 ±0,1 detik) lalu di-cache per proses API; gunakan `?probe=1` atau `POST /api/settings/probe-encoder` untuk mengulang.
- **`PUT /api/settings/elevenlabs`** menulis `config/presets.json` dalam format 2 spasi; komentar/format khusus tidak dipertahankan (JSON murni).
- `createApp({ extraRouters })` di `app.js`; `publishRoutes` didaftarkan di `index.js`.

---

## 7. Hasil Pengujian

### 7.1 Test API — `npm test`: **35 pass, 0 fail**

8 test baru di `apps/api/test/fase4.test.js` (sandbox `data/temp/test-fase4-*`, tidak menyentuh state/preset asli):

| Test | Cakupan |
| --- | --- |
| `config/schedule.json & accounts.example.json` | Struktur, timezone, gap 15–30, 4 platform, template akun lengkap. |
| `scheduler: catch-up …` | Mulai 09:05 WIB, lanjutan jeda 15 & 30 menit (random tetap), batas 4 item → 11:30, item ke-6 → 16:30. |
| `scheduler: dekat jam tayang …` | 11:00 → 11:30 (slot), slot terpakai → 16:30, catch-up nonaktif → 11:30, 20:05 → catch-up 20:10 sebelum 07:00 besok. |
| `normalizePlatforms` | Alias (`tiktok`, `IG Reels`, `yt`, `facebook`), string koma, fallback, duplikat, platform tak dikenal → `INVALID_PLATFORM`. |
| `settings: update preset ElevenLabs` | Validasi rentang/voice ID/toggle, update parsial camel & snake case, file lain di preset utuh, reload `loadPreset`, voice kosong = otomatis. |
| `media helper` | Path valid, prefix `media/asset/` & backslash, traversal/drive absolut/null byte ditolak, resolusi MIME, file hilang → `MEDIA_NOT_FOUND`. |
| `HTTP publish` | Seed job `EDITED` + file dummy → `ready`; validasi 400/404/409; `schedule` otomatis → `SCHEDULED` di `queue.db.json` + `sheets_fallback.json`; Range 206 `/api/jobs/:id/video`; `/api/media/...` & `?path=`; traversal 403; URL invalid 400; `mark-posted` → `POSTED` + URL + `publish_attempts`; reschedule job `POSTED` 409; voiceover belum ada 404. |
| `HTTP settings` | Snapshot disk C/D (`ok`, `totalBytes > freeBytes > 0`), integrasi, probe berisi `h264_nvenc`, schedule config, path preset; `PUT /settings/elevenlabs` mengubah salinan preset sandbox; validasi 400. |

27 test lama (Modul 1, 2, sanitasi, caption, FFmpeg NVENC live, producer integration, Sheets mapping) tetap lulus.

### 7.2 Build Web — `npm --workspace=apps/web run build`

```text
vite v8.4.6 building client environment for production...
✓ 27 modules transformed.
dist/index.html                   0.88 kB │ gzip:  0.53 kB
dist/assets/index-*.css          45.10 kB │ gzip:  9.27 kB
dist/assets/index-*.js          305.50 kB │ gzip: 91.28 kB
✓ built in ~150 ms
```

Tidak ada error kompilasi atau error path Windows (root mengandung spasi & `&`).

### 7.3 `npm install` di `apps/web`

- `cd apps/web; npm install` → `up to date, audited 140 packages`, 0 vulnerabilities.
- Log npm terbaru tertulis di `data\cache\npm\_logs` (Drive D), dan `.npmrc` root terbaca sebagai workspace root (`cache=D:\NURROKHIM STL\PROJECT\SYS_SCARP & PUBLISH\data\cache\npm`). Tidak ada lockfile terpisah di `apps/web`.
- Ukuran cache npm Drive D saat pengujian: ±138,8 MB.

### 7.4 Runtime `start-suite.bat`

- Dijalankan via `cmd.exe /c start-suite.bat` (output dialihkan ke file) → selesai dengan exit code 0; dua jendela layanan hidup:
  - API `127.0.0.1:4000` (PID terverifikasi via `Get-NetTCPConnection`), `GET /api/health` → `{ ok: true, name: 'affiliate-clipper-suite-api', version: '0.2.0' }`.
  - Web `127.0.0.1:5173`, `GET /` → HTML dashboard.
- Verifikasi melalui proxy Vite (`http://localhost:5173/api/...`):
  - `/api/status` → 1 job, encoder `h264_nvenc`, yt-dlp tersedia, Gemini/ElevenLabs/Sheets belum dikonfigurasi.
  - `/api/publish/ready` → slots `07:00,11:30,16:30,20:00`, gap `15-30`, counts 0/0/0 (job sampel masih `DOWNLOADED`).
  - `/api/settings` → `h264_nvenc` tersedia (1196 ms); Drive C sisa ±45,6 GB / 130,3 GB; Drive D sisa ±297,3 GB / 345,5 GB.
  - `/api/media/sesi(25.12.2026)/Tes-Modul-1-Zoo-Video-Pendek/raw/source.mp4` dengan `Range: bytes=0-99` → `206 Partial Content`, `content-range: bytes 0-99/533932`.
  - `/api/media?path=../package.json` → `403 UNSAFE_PATH`; file final sampel via `?path=` → `200 video/mp4` (13.530.643 bytes).
  - `curl -N http://localhost:5173/api/events` → `retry: 3000` + `event: hello` (SSE melewati proxy Vite).

### 7.5 Smoke test browser headless (Chrome 131 via CDP)

- Desktop 1440×1100 & mobile 390×844 (DPR 2), navigasi ke `http://localhost:5173/`, klik keempat tab.
- Hasil: judul & heading tiap tab benar, `SSE real-time aktif`, dock terminal terbuka di desktop (4 baris log probe encoder FFMPEG tampil) dan tertutup di mobile, tab Settings menampilkan "Status koneksi layanan", `h264_nvenc` "Tersedia & siap dipakai", Drive C: & D:, "Editor ElevenLabs" + slider, dan ringkasan catch-up.
- **0 exception Runtime, 0 console error, 0 log error**; `scrollWidth − innerWidth` = 0px di semua tab mobile, −17px (scrollbar) di desktop. Screenshot desktop & mobile diperiksa visual.

### 7.6 `npm run verify:sheets-schema`

Skema tetap valid (`ContentQueue` 30 kolom) dan kini memuat status `POSTED` di `statusFlow`/enum.

---

## 8. Batasan & Catatan Operasional

- **Kunci API kosong:** `GEMINI_API_KEY` & `ELEVENLABS_API_KEY` di `.env` belum diisi; tombol Gemini/ElevenLabs/Penuh nonaktif di UI sampai diisi lalu API di-restart. Alur HTTP-nya sudah teruji dengan mock pada test Fase 3.
- **Google Sheets:** masih fallback lokal (`data/state/sheets_fallback.json`); jalur tulis `googleapis` ke `ContentQueue` + `ScrapeDocumentation` sudah dipanggil oleh `scheduleJob`/`markJobPosted` (via `syncJobEverywhere`) dan tinggal diisi kredensial asli.
- **Job sampel:** `queue.db.json` masih berisi 1 job berstatus `DOWNLOADED` (belum dijadwalkan/diposting). Folder `final/ready_to_upload.mp4` dummy Fase 3 tetap ada dan dapat diputar lewat `/api/media/...`; untuk mencoba alur publish penuh, produksi job tersebut dulu (butuh API key) atau ubah statusnya lewat alur produksi.
- **Upload otomatis platform:** belum ada; Modul 3 menyiapkan paket konten + folder + jadwal + status.
- **`open-folder`** membutuhkan sesi desktop Windows interaktif; pada lingkungan headless/server akan mengembalikan `FOLDER_OPEN_FAILED`.
- **Probe encoder** di-cache per proses; restart API atau panggil `?probe=1` untuk mengulang.
- **SAAT INI layanan hasil uji `start-suite.bat` berjalan di latar** (API 4000 & Web 5173). Bila sesi ditutup, jalankan ulang dengan klik dua kali `start-suite.bat`.

---

## 9. Cara Menjalankan & Menguji Ulang

```powershell
# Dari root proyek
cd "D:\NURROKHIM STL\PROJECT\SYS_SCARP & PUBLISH"

# 1) Cara utama: klik dua kali start-suite.bat, atau dari terminal:
cmd /c start-suite.bat
# Browser otomatis terbuka ke http://localhost:5173

# 2) Alternatif manual:
npm run dev            # API :4000 + Web :5173 (concurrently)

# 3) Build & test
npm --workspace=apps/web run build
npm test

# 4) Uji endpoint kunci (PowerShell)
Invoke-RestMethod http://127.0.0.1:4000/api/health
Invoke-RestMethod http://127.0.0.1:4000/api/publish/ready
Invoke-RestMethod http://127.0.0.1:4000/api/settings
$id = "7d9e7d38-b147-4884-bb84-07e956e7d1d8"
# contoh setelah job berstatus EDITED:
Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:4000/api/publish/$id/schedule" -ContentType 'application/json' -Body '{"platforms":["tiktok_affiliate","ig_reels"]}'
Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:4000/api/publish/$id/mark-posted" -ContentType 'application/json' -Body '{"publishUrl":"https://www.tiktok.com/@akun/video/123","platforms":["tiktok_affiliate"]}'
Invoke-RestMethod -Method PUT  -Uri "http://127.0.0.1:4000/api/settings/elevenlabs" -ContentType 'application/json' -Body '{"voiceId":"","stability":0.5,"similarityBoost":0.75}'
```

> Catatan: `schedule`/`mark-posted` membuahkan `422 FINAL_VIDEO_NOT_FOUND` untuk job yang belum dirender; selesaikan produksi terlebih dahulu.
