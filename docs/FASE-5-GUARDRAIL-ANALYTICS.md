# Bagian 5 — Guardrail: Analytics & Review Loop (Evaluasi H+1 / H+3 / H+7)

Catatan penyempurnaan terakhir proyek **Affiliate Clipper Suite**: layanan evaluasi performa video `POSTED`, review loop H+1/H+3/H+7, ekstraksi pola hook video pemenang, integrasi ke prompt Gemini, tab web ke-5, dan skrip pembersihan aman `data/temp/`.

## 1. Ringkasan file baru / berubah

| Area | File | Perubahan |
| --- | --- | --- |
| Layanan evaluasi | `apps/api/src/services/evaluator.js` | **Baru.** Jadwal review H+1/H+3/H+7, klasifikasi `WINNER`/`AVERAGE`/`FLOP`, simpan evaluasi ke `queue.db.json`, ekstraksi pola hook + struktur naskah, kelola `data/state/winning_hooks.json`, prompt reference builder untuk Gemini. |
| Gemini | `apps/api/src/services/gemini.js` | `buildScriptPrompt()` & `generateScript()` otomatis membaca `data/state/winning_hooks.json` dan menyisipkan referensi pola hook pemenang ke prompt (placeholder `{{winning_hooks}}` + fallback append untuk template lama). |
| Google Sheets | `apps/api/src/services/sheets.js` | Tab baru `PerformanceReview` (34 kolom) + fallback lokal `data/state/performance_fallback.json`; kolom numerik evaluasi dikenali `rowToJob`. |
| Skema Sheets | `scripts/backup-sheets-schema.json` | Tambah sheet `PerformanceReview` (kolom `job_id`, `h1_*`, `h3_*`, `h7_*`, `latest_*`, `winning_hook_id`, `winning_marked_at`, `notes`) dan `spreadsheet.performanceReviewSheet`. `ContentQueue` tetap 30 kolom, `ScrapeDocumentation` tetap 15 kolom. |
| Endpoint | `apps/api/src/routes/analytics.js` | **Baru.** `GET /api/analytics`, `GET /api/analytics/winning-hooks`, `DELETE /api/analytics/winning-hooks/:hookId`, `POST /api/analytics/:jobId/evaluate`, `POST /api/analytics/:jobId/mark-winning`. |
| Registrasi API | `apps/api/src/index.js`, `apps/api/src/routes/system.js` | Router analytics didaftarkan di `createApp({ extraRouters })`; `/api/status` menampilkan `capabilities.analytics`; log startup menampilkan jumlah referensi winning hooks. |
| Preset | `config/presets.json` | Section `analytics` (ambang `winnerMinViews`, `averageMinViews`, `winnerMinClicks`, `averageMinClicks`, `maxWinningHooksInPrompt`) + prompt `script.promptTemplate` memuat `{{winning_hooks}}`. |
| Web UI | `apps/web/src/pages/AnalyticsStudio.jsx` | **Baru.** Tab ke-5 **Analytics & Review Loop**: kartu video POSTED + milestone H+1/H+3/H+7, form metrik & `status_performa`, tombol **Jadikan Referensi Winning Hook**, koleksi Winning Hooks aktif. |
| Web shell | `apps/web/src/App.jsx`, `apps/web/src/lib/api.js`, `apps/web/src/lib/format.js`, `apps/web/src/components/Icons.jsx`, `apps/web/src/styles.css` | Tab ke-5, `api.del()`, event SSE analytics di Terminal Log, ikon `trendingUp`/`trophy`, styling komponen analytics. |
| Cache cleanup | `scripts/cleanup-temp.ps1` | **Baru.** Pembersih aman hanya untuk `data/temp/` dengan guardrail path, proteksi job `FAILED`/`ERROR`, batas umur file, dan mode `-DryRun`. |
| Test | `apps/api/test/fase5.test.js` | **Baru.** 5 test: unit klasifikasi/jadwal/ekstraksi, skema & pemetaan Sheets, alur HTTP lengkap + prompt Gemini, validasi job non-POSTED & jendela H+1, fallback model Gemini retired HTTP 404 → `gemini-3.5-flash-lite`. |
| NPM script | `package.json` | Tambah `npm run cleanup:temp`. |

## 2. Model data evaluasi

Setiap job `POSTED`/`PUBLISHED` di `data/state/queue.db.json` mendapat:

```json
{
  "evaluation": {
    "h1": {
      "checked_at": "2026-12-26T08:00:00.000Z",
      "updated_at": "2026-12-26T08:00:00.000Z",
      "views": 120000,
      "likes": 8000,
      "comments": 350,
      "clicks": 1500,
      "status_performa": "WINNER",
      "status_source": "auto",
      "auto_status": "WINNER",
      "note": "Hook pertanyaan terbukti kuat"
    },
    "h3": { "...": "..." },
    "h7": { "...": "..." }
  },
  "h1_views": 120000,
  "h1_likes": 8000,
  "h1_comments": 350,
  "h1_clicks": 1500,
  "h1_status_performa": "WINNER",
  "h1_checked_at": "2026-12-26T08:00:00.000Z",
  "evaluation_updated_at": "2026-12-26T08:00:00.000Z",
  "winning_hook_id": "<job id bila sudah ditandai>",
  "winning_marked_at": "2026-12-26T08:05:00.000Z"
}
```

- **Jadwal milestone:** H+1 = `posted_at/published_at + 1 hari`, H+3 = `+3 hari`, H+7 = `+7 hari`.
- **Status milestone:** `done` (sudah dievaluasi), `due` (jatuh tempo), `upcoming` (belum waktunya).
- **video masuk jendela review** bila sudah melewati H+1 atau sudah punya minimal satu evaluasi.
- **Klasifikasi otomatis** (bila `status_performa` tidak dipilih manual): `WINNER` jika `views ≥ 50.000` atau `clicks ≥ 1.000`; `AVERAGE` jika `views ≥ 5.000` atau `clicks ≥ 100`; selain itu `FLOP`. Semua ambang dapat diubah di `config/presets.json -> analytics.thresholds`.
- **Google Sheets:** tab `PerformanceReview`, satu baris per job (upsert berdasarkan `job_id`). Bila `GOOGLE_SHEETS_ID`/kredensial belum diisi, baris ditulis ke `data/state/performance_fallback.json` tanpa crash.

## 3. Winning Content → `data/state/winning_hooks.json` → Gemini

`POST /api/analytics/:jobId/mark-winning` (body `{ milestone?: "h1"|"h3"|"h7" }`):

1. Validasi job berstatus `POSTED` dan milestone sudah dievaluasi (jika belum → `400 EVALUATION_REQUIRED`).
2. Set milestone terpilih menjadi `WINNER` (status manual), simpan ke state + Sheets/fallback.
3. Ekstrak dari naskah (`job.naskah`, `job.script_text`, atau `assets/naskah.txt`; fallback caption/judul):
   - `hook` (kalimat pembuka, maks ±220 karakter),
   - `hook_pattern` + `hook_tags` (`pertanyaan`, `angka`, `sapaan-langsung`, `urgensi`, `curiosity-gap`, `peringatan`, `manfaat`),
   - `structure` (beats `hook` → `isi` → `cta`) dan `structure_summary`,
   - snapshot `metrics` + `milestone` + `status_performa: "WINNER"`.
4. Simpan/upsert ke `data/state/winning_hooks.json` (maks 100 referensi, terbaru di atas).
5. Saat **Generate Naskah AI** di Production Studio, `gemini.js` memuat referensi terbaru (maks `analytics.maxWinningHooksInPrompt`, default 5) ke prompt dengan instruksi mempelajari **pola** tanpa menyalin kalimat. Hasil `generateScript()` menyertakan `winning_hooks_used`.

Contoh blok prompt yang disisipkan:

```text
REFERENSI POLA HOOK PEMENANG (dari data/state/winning_hooks.json — pelajari POLA-nya, JANGAN menyalin kalimat/contoh secara verbatim):
1. "Video Kopi Hemat" — H+1 · WINNER · 120.000 views · 8.000 likes · 350 komentar · 1.500 klik
   Pola hook: Pertanyaan pemicu rasa ingin tahu [pertanyaan, sapaan-langsung]
   Contoh hook: "Kenapa kamu masih beli kopi mahal tiap hari?"
   Struktur naskah: Hook (pertanyaan pemicu rasa ingin tahu) → Isi/Manfaat (2 kalimat) → CTA (1 kalimat)
```

### Endpoint analytics

| Method | Path | Body / Keterangan |
| --- | --- | --- |
| GET | `/api/analytics` | Ringkasan: `queue` (video POSTED + `schedule`), `counts`, `winningHooks`, `config`, status Sheets. |
| GET | `/api/analytics/winning-hooks` | Koleksi referensi aktif (`count`, `winningHooks`). |
| DELETE | `/api/analytics/winning-hooks/:hookId` | Hapus referensi berdasarkan `id`/`job_id`; tautan `winning_hook_id` di job dibersihkan. |
| POST | `/api/analytics/:jobId/evaluate` | `{ milestone?, views?, likes?, comments?, clicks?, status_performa?, note? }`. Metrik yang tidak dikirim mempertahankan nilai milestone sebelumnya. |
| POST | `/api/analytics/:jobId/mark-winning` | `{ milestone? }`. Mengekstrak pola hook & struktur naskah ke `winning_hooks.json`. |

Kode error baru: `INVALID_MILESTONE`, `INVALID_EVALUATION_VALUE`, `INVALID_PERFORMANCE_STATUS`, `EVALUATION_METRICS_REQUIRED`, `EVALUATION_REQUIRED`, `WINNING_HOOK_NOT_FOUND`, `INVALID_HOOK_ID` (400/404), serta `INVALID_JOB_STATUS` (409) untuk job non-POSTED.

## 4. Tab ke-5 Web: Analytics & Review Loop

- **Kartu statistik:** Video Posted, Jatuh Tempo Review, Sudah Dievaluasi, Winning Hooks Aktif.
- **Filter antrean:** Masuk jadwal cek (default), Jatuh tempo, Sudah dievaluasi, Semua POSTED.
- **Kartu review per video POSTED:** milestone H+1/H+3/H+7 (status done/due/upcoming), form `views`, `likes`, `comments`, `clicks`, `status_performa` (Otomatis/WINNER/AVERAGE/FLOP), catatan, tombol **Simpan Evaluasi** dan **Jadikan Referensi Winning Hook** (menyimpan evaluasi lalu menandai winning).
- **Koleksi Winning Hooks:** pola hook, tag, ringkasan struktur, beat naskah (collapsible), metrik, tombol hapus.
- Event SSE `analytics.updated`, `analytics.winning`, `analytics.winning.removed` tampil di Terminal Log (sumber `ANALYTICS`) dan memicu refresh otomatis dashboard.

## 5. `scripts/cleanup-temp.ps1`

```powershell
npm run cleanup:temp
# atau
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1 -DryRun
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File scripts/cleanup-temp.ps1 -MinAgeMinutes 30
```

Guardrail:

- Root dibatasi ke `<projectRoot>\data\temp`; ada validasi path keras (harus berada di dalam `data/`, bukan `data/` itu sendiri, dan tidak beririsan dengan `media/asset`).
- Membaca `data/state/queue.db.json` (read-only) dan melindungi token `id`, `job_folder`, `session_folder`, serta path job berstatus `FAILED`/`ERROR` yang kebetulan berada di dalam temp.
- File yang lebih baru dari `-MinAgeMinutes` (default 10) dilewati agar proses aktif tidak terganggu; junction/symlink (reparse point) dilewati; file terkunci dicatat sebagai gagal tanpa menghentikan pembersihan.
- Folder `data/temp` sendiri, `media/asset`, `data/state`, dan `data/cache` tidak pernah dihapus.
- `-DryRun` menampilkan rencana tanpa menghapus apa pun.

## 6. Hasil uji Bagian 5

- `npm test` → **42 pass, 0 fail** (36 test Fase 2–4 + 5 test `apps/api/test/fase5.test.js` + 1 test alur baru metadata 4 platform & edit manual).
- `npm --workspace=apps/web run build` → sukses (Vite 8; `dist/index.html`, CSS ±49.6 KB, JS ±325.4 KB).
- Runtime: API `http://127.0.0.1:4000` + Web `http://127.0.0.1:5173` hidup kembali setelah restart; `/api/health`, `/api/status` (capabilities.analytics), `/api/analytics`, `/api/analytics/winning-hooks`, `/api/publish/ready`, proxy `/api/analytics` via 5173, dan modul `AnalyticsStudio.jsx` merespons 200.
- `scripts/cleanup-temp.ps1 -DryRun -MinAgeMinutes 0` → guardrail lolos, melaporkan kandidat file temp tanpa menghapus apa pun.
- Catatan data aktual: belum ada job berstatus `POSTED` di `queue.db.json` dan `winning_hooks.json` belum berisi referensi (0). UI menampilkan empty state yang jelas; fitur diuji lengkap lewat test tersandbox (termasuk mock request Gemini).
- `GEMINI_API_KEY`, `ELEVENLABS_API_KEY`, dan Google Sheets masih belum diisi di `.env`; sistem berjalan pada mode fallback lokal seperti fase sebelumnya.
