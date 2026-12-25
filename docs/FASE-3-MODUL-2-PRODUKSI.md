# Dokumentasi Fase 3 — Modul 2: Mesin Produksi

| Atribut | Nilai |
| --- | --- |
| Proyek | Affiliate Clipper Suite |
| Root | `D:\NURROKHIM STL\PROJECT\SYS_SCARP & PUBLISH` |
| Tanggal | 25 Desember 2026 |
| Status | Selesai & terverifikasi (27 test lulus, render sampel live lulus) |
| Dokumen terkait | [`README.md`](../README.md), [`docs/README.md`](./README.md) |

---

## 1. Ringkasan

Modul 2 mengubah video mentah berstatus `DOWNLOADED` menjadi video vertikal siap unggah (`EDITED`) melalui tiga langkah yang dapat dijalankan mandiri atau berurutan:

1. **Naskah & subtitle** — Gemini (`@google/generative-ai`) menulis naskah affiliate transformatif dari `caption_src`/topik video, lalu sistem menulis `assets/naskah.txt`, `assets/script.json`, `assets/captions.ass`, dan `assets/captions.srt`.
2. **Voiceover** — ElevenLabs Text-to-Speech menghasilkan `assets/voiceover.mp3`; subtitle ditulis ulang agar sinkron dengan durasi voiceover asli.
3. **Render anti-duplikat** — FFmpeg GPU (`h264_nvenc`, fallback otomatis `libx264`) pada antrean serial menghasilkan `final/ready_to_upload.mp4` dengan transform zoom/eq ringan, audio `loudnorm` (+ BGM opsional), subtitle burn-in, metadata bersih, dan status `EDITED`.

Seluruh parameter AI, ElevenLabs, transformasi, audio, subtitle, dan encoding berada di `config/presets.json` — tidak di-hardcode di service.

---

## 2. Alur Status

```text
DOWNLOADED
   │  POST /api/produce/:jobId/script        (Gemini + tulis ASS/SRT)
   ▼
SCRIPT_READY ── PATCH /api/produce/:jobId/script  (edit manual, regenerate ASS/SRT)
   │  POST /api/produce/:jobId/voiceover    (ElevenLabs + sinkron subtitle)
   ▼
SCRIPT_READY (+ voiceover_path, voiceover_duration_seconds)
   │  POST /api/produce/:jobId/render       (FFmpeg antrean serial)
   ▼
EDITED  ──► siap dipakai Modul 3 (Publish)
```

- Status `SCRIPT_READY` ditambahkan ke `queue.db.json`, `scripts/backup-sheets-schema.json` (`statusFlow` dan enum `ContentQueue` + `ScrapeDocumentation`), serta `apps/web/src/lib/format.js`.
- Kegagalan pada salah satu langkah menandai job `FAILED` + `last_error` dan tersinkron ke Sheets/fallback.
- Menjalankan ulang `script` atau `PATCH` manual meng-invalidate artefak hilir di state (`voiceover_*`, `final_video_path`, `render_*` dikosongkan) agar tidak memakai voiceover/final lama.
- `POST /api/produce/:jobId/all` (dan alias lama `POST /api/jobs/:id/produce`) menjalankan script → voiceover → render berurutan.

---

## 3. Perubahan File

| File | Perubahan |
| --- | --- |
| `config/presets.json` | Versi 2: section `script`, `elevenlabs`, `transform`, `subtitle`, `audio` (normalization + bgm), `encoding`, `encoders`, `video`, `container`, `processing`, `output` |
| `apps/api/src/services/gemini.js` | Ditulis ulang dengan `@google/generative-ai`; prompt & skema dari preset; retry JSON maks 2x; penulis artefak naskah/subtitle |
| `apps/api/src/services/elevenlabs.js` | Ditulis ulang; parameter dari preset; voice default `.env`; klasifikasi error & retry |
| `apps/api/src/services/ffmpeg.js` | Ditulis ulang; probe encoder runtime, larangan AV1, transform zoom/eq, loudnorm + BGM amix, subtitle ASS→SRT, metadata global+stream, progress streaming, antrean serial |
| `apps/api/src/services/producer.js` | Modular: `runScriptStep`, `updateScriptManual`, `runVoiceoverStep`, `runRenderStep`, `produceJob`; lock per job; event SSE |
| `apps/api/src/routes/produce.js` | 5 endpoint modular + alias lama |
| `apps/api/src/index.js` | Log startup ringkasan pipeline produksi |
| `apps/api/src/utils/process.js` | Tambah callback `onLine` untuk streaming stdout/stderr |
| `apps/api/src/utils/captions.js` | Gaya ASS dari preset (bold, warna, outline, shadow, margin, alignment) |
| `scripts/backup-sheets-schema.json` | Tambah status `SCRIPT_READY` |
| `apps/web/src/lib/format.js`, `apps/web/src/pages/ProductionStudio.jsx`, `apps/web/dist` | Status & event produksi baru; job `SCRIPT_READY` tampil di antrean; UI di-rebuild |
| `apps/api/test/module2.test.js` | 5 test baru Fase 3 |
| `apps/api/test/producer.integration.test.js` | Disesuaikan untuk header `Headers` SDK & respons `script_text`/`segments` |
| `apps/api/package.json` | Tambah `@google/generative-ai@^0.24.1` |

Dependensi baru: `@google/generative-ai@0.24.1` (cache npm tetap di Drive D: `data/cache/npm`).

---

## 4. Referensi Preset (`config/presets.json`)

### 4.1 `script`
| Key | Nilai |
| --- | --- |
| `provider` / `model` | `google-gemini` / `gemini-3.5-flash-lite` (fallback otomatis bila model lama HTTP 404 retired) |
| `language` / `style` | `id-ID` / `affiliate persuasif` |
| `targetDurationSeconds` | `min: 30`, `max: 45` |
| `wordsPerSecond` | `min: 2.2`, `max: 2.8` |
| `temperature` / `maxOutputTokens` | `0.85` / `3072` |
| `maxRetriesOnInvalidJson` | `2` (total maks 3 percobaan) |
| `outputFormat` | `json` dengan skema `{ script_text: string, segments: [{ start, end, text }] }` |
| `systemInstruction`, `promptTemplate` | Dipisah di preset; placeholder `{{title}} {{creator}} {{platform}} {{caption}} {{topic}} {{minDuration}} {{maxDuration}} {{minWords}} {{maxWords}} {{style}}` |

### 4.2 `elevenlabs`
| Key | Nilai |
| --- | --- |
| `apiBaseUrl` | `https://api.elevenlabs.io/v1` |
| `voiceId` | `""` → fallback `ELEVENLABS_VOICE_ID` di `.env`, lalu voice premade pertama |
| `modelId` | `eleven_multilingual_v2` |
| `outputFormat` | `mp3_44100_128` |
| `stability` / `similarityBoost` | `0.5` / `0.75` |
| `style` / `useSpeakerBoost` | `0.2` / `true` |
| `maxRetries` / `retryDelayMs` / `timeoutMs` | `2` / `1000` / `180000` |

### 4.3 `transform`
- `zoom: 1.03` → scale cover ke 1112×1978 lalu crop pusat ke 1080×1920.
- `eq: { brightness: 0.02, contrast: 1.04, saturation: 1.05 }` → filter `eq=brightness=0.02:contrast=1.04:saturation=1.05`.

### 4.4 `audio`
- `codec: aac`, `bitrate: 192k`, `sampleRate: 48000`, `channels: 2`.
- `normalization`: `{ enabled: true, filter: "loudnorm", params: "I=-16:TP=-1.5:LRA=11" }`.
- `bgm`: `{ enabled: true, file: "assets/bgm.mp3", volume: 0.12, amixInputs: 2, dropoutTransition: 2, loop: true }` — hanya dipakai bila file BGM benar-benar ada di folder job.

### 4.5 `subtitle`
- `burnIn: true`, `priority: ["ass", "srt"]`.
- `assFile: assets/captions.ass`, `srtFile: assets/captions.srt`.
- Gaya ASS: `Arial 64`, bold, `&H00FFFFFF` putih, outline `&H00000000` tebal 5, shadow 1, alignment 2 (bawah tengah), margin V 260, L/R 80.
- Fallback SRT memakai `force_style`: `FontName=Arial,FontSize=20,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H80000000,Outline=2,Shadow=1,Alignment=2,MarginV=40`.

### 4.6 `encoding` / `encoders` / `processing`
- `encoding`: `codec: h264_nvenc`, `fallbackCodec: libx264`, `preset: p4`, `cq: 23`, `pixelFormat: yuv420p`, `audioSampleRate: 48000`, `faststart: true`, `disallowAv1: true`, `removeMetadata: true`, `discardSourceAudio: true`.
- `encoders.h264_nvenc`: `preset p4`, `tune hq`, `rc vbr`, `cq 23`, `b 0`, `profile high`, `level 4.2`.
- `encoders.libx264`: `preset veryfast`, `crf 20`, `profile high`, `level 4.2`.
- `encoders.forbidden`: `av1`, `libsvtav1`, `libaom-av1`, `av1_nvenc`, `av1_amf`, `av1_qsv` → ditolak dengan `ENCODER_NOT_ALLOWED`.
- `processing`: `loopVideo: true`, `shortest: true`, `stripMetadata: true`, `bitexact: true`, `discardSourceAudio: true`, `dynamicEncoderProbe: true`, `maxConcurrentRenders: 1`.
- `output`: `assets/voiceover.mp3`, `assets/captions.ass`, `assets/captions.srt`, `assets/naskah.txt`, `assets/script.json`, `final/ready_to_upload.mp4`.

---

## 5. Endpoint API

| Method | Path | Fungsi |
| --- | --- | --- |
| POST | `/api/produce/:jobId/script` | Gemini → naskah + `captions.ass/.srt` + draft, status `SCRIPT_READY`. Body opsional `{ "topic": "..." }` |
| PATCH | `/api/produce/:jobId/script` | Simpan editan manual `{ "script_text": "...", "segments"?: [...], "durationSeconds"?: 30 }`, regenerate `.ass/.srt`, status `SCRIPT_READY` |
| POST | `/api/produce/:jobId/voiceover` | ElevenLabs → `assets/voiceover.mp3`, ukur durasi, sinkronkan ulang subtitle, status tetap `SCRIPT_READY` |
| POST | `/api/produce/:jobId/render` | FFmpeg antrean serial → `final/ready_to_upload.mp4`, status `EDITED` |
| POST | `/api/produce/:jobId/all` | script → voiceover → render berurutan |
| POST | `/api/jobs/:id/produce` | Alias kompatibilitas UI untuk `/all` |
| GET | `/api/events` | SSE: `suite` (semua event) & `log` (khusus log/progress/retry) |

### Contoh respons sukses (ringkas)

```json
// POST /api/produce/:jobId/script  → 201
{
  "job": { "id": "...", "status": "SCRIPT_READY", "naskah": "...", "script_model": "gemini-3.5-flash-lite" },
  "script": { "script_text": "...", "segments": [{ "start": 0, "end": 2, "text": "..." }], "model": "gemini-3.5-flash-lite", "attempts": 1 },
  "captions": { "count": 3, "assPath": "...\\assets\\captions.ass", "srtPath": "...\\assets\\captions.srt", "naskahPath": "...", "scriptJsonPath": "..." },
  "sheets": { "synced": false, "reason": "..." },
  "documentation": { "synced": false, "mode": "local-fallback", "fallbackPath": "..." },
  "warnings": ["..."]
}
```

Respons `voiceover`, `render`, `all` mengikuti pola sama (`job`, `voice`/`render`/`script`, `captions`, `sheets`, `documentation`, `warnings`).

### Kode error penting
| Kode | HTTP | Arti |
| --- | --- | --- |
| `JOB_NOT_FOUND` | 404 | Job tidak ada di `queue.db.json` |
| `INVALID_JOB_STATUS` | 409 | Status job tidak cocok untuk langkah tersebut |
| `PRODUCTION_IN_PROGRESS` | 409 | Job sedang diproses langkah lain |
| `GEMINI_NOT_CONFIGURED` | 400 | `GEMINI_API_KEY` kosong |
| `GEMINI_BAD_RESPONSE` | 502 | JSON/skema Gemini tidak valid setelah 3 percobaan |
| `GEMINI_QUOTA_EXCEEDED` / `GEMINI_API_ERROR` / `GEMINI_NETWORK_ERROR` / `GEMINI_BLOCKED` | 502/422 | Error Gemini |
| `ELEVENLABS_NOT_CONFIGURED` | 400 | `ELEVENLABS_API_KEY` kosong |
| `ELEVENLABS_AUTH_ERROR` | 502 | API key salah/tidak berakses (tanpa retry) |
| `ELEVENLABS_QUOTA_EXCEEDED` | 502 | Kuota/kredit habis (tanpa retry) |
| `ELEVENLABS_RATE_LIMITED` / `ELEVENLABS_SERVER_ERROR` / `ELEVENLABS_NETWORK_ERROR` | 502 | Retry maks 2x lalu gagal |
| `SCRIPT_REQUIRED` / `VOICEOVER_REQUIRED` | 409 | Langkah prasyarat belum dijalankan |
| `EMPTY_SCRIPT` / `INVALID_SEGMENTS` | 400 | Payload PATCH tidak valid |
| `ENCODER_NOT_ALLOWED` | 500 | Upaya memakai encoder AV1 |
| `ENCODER_UNAVAILABLE` | 500 | `h264_nvenc` & `libx264` sama-sama gagal probe |
| `CAPTIONS_NOT_FOUND` | 422 | Tidak ada `assets/captions.ass` maupun `.srt` saat render |

---

## 6. Detail Layanan

### 6.1 `gemini.js`
- `generateScript({ job, preset, topic })` → `{ script_text, segments, model, attempts }`.
- Memakai `new GoogleGenerativeAI(env.geminiApiKey)` → `getGenerativeModel({ model, systemInstruction, generationConfig })`.
- Menerima format baru `{ script_text, segments }` dan tetap toleran format lama `{ naskah, captions }`.
- Retry hanya untuk JSON/skema tidak valid (maks 2 retry / 3 percobaan) dengan pesan koreksi `[PERBAIKAN n/2]`; error API/blokir langsung dilempar.
- `writeScriptArtifacts()` menulis `naskah.txt`, `script.json` (script, segments, cues, meta), `captions.ass`, `captions.srt`.
- `buildCuesForDuration()` menskalakan timing segmen ke durasi target: maks akhir segmen → durasi voiceover asli (saat voiceover) → fallback `script.targetDurationSeconds.max`.
- `buildSegmentsFromText()` dipakai PATCH manual: pecah teks menjadi cue (maks 46 karakter / 8 kata per cue) dan sebar timing merata.

### 6.2 `elevenlabs.js`
- `POST {apiBaseUrl}/text-to-speech/{voiceId}?output_format=mp3_44100_128`.
- Body: `text`, `model_id`, `voice_settings { stability, similarity_boost, style, use_speaker_boost }`.
- Retry maks 2x untuk error network, 429 non-kuota, 5xx; tidak retry untuk 401/403/402/kuota.
- File ditulis atomik (`tmp` lalu `rename`) ke `assets/voiceover.mp3`.

### 6.3 `ffmpeg.js`
- **Antrean serial:** `renderVideo()` membungkus eksekusi dengan `renderQueue.enqueue()` (`MAX_CONCURRENT_RENDERS=1`).
- **Probe encoder runtime:** `probeEncoder()` menjalankan encode lavfi singkat (`color 256x256`, 3 frame, `-f null -`) untuk `h264_nvenc` lalu `libx264`; hasil di-cache per proses. Urutan encoder yang tersedia dipakai saat render; fallback tetap dicoba bila encoder utama gagal saat render.
- **Filter video:** `scale=1112:1978:force_original_aspect_ratio=increase,crop=1080:1920,eq=brightness=0.02:contrast=1.04:saturation=1.05,setsar=1,fps=30,subtitles=assets/captions.ass` (atau `subtitles=assets/captions.srt:force_style='...'`).
- **Audio:** audio asli video sumber tidak dipetakan. Tanpa BGM: `-af loudnorm=I=-16:TP=-1.5:LRA=11 -map 1:a:0`. Dengan BGM (`assets/bgm.mp3` ada): input ketiga `-stream_loop -1 -i assets/bgm.mp3`, `-filter_complex "[1:a:0]loudnorm=I=-16:TP=-1.5:LRA=11[voice];[2:a:0]volume=0.12[bgm];[voice][bgm]amix=inputs=2:duration=first:dropout_transition=2[aout]" -map "[aout]"`.
- **Sinkronisasi durasi:** `-stream_loop -1` pada input video + `-shortest`; durasi mengikuti voiceover.
- **Output:** `-c:v <encoder>` + arg preset, `-pix_fmt yuv420p -r 30`, `-c:a aac -b:a 192k -ar 48000 -ac 2`, `-movflags +faststart -f mp4`.
- **Metadata bersih:** `-map_metadata -1 -map_chapters -1 -map_metadata:s:v -1 -map_metadata:s:a -1 -metadata:s:v:0 encoder= -metadata:s:a:0 encoder= -empty_hdlr_name true -write_tmcd 0 -fflags +bitexact`. Sisa yang tidak bisa dihilangkan dari MP4 hanya `language=und` (field mdhd) dan brand `ftyp` (`major_brand`, `minor_version`, `compatible_brands`).
- **cwd & path:** `spawn` FFmpeg dijalankan dengan `cwd = folder job`; argumen media memakai path relatif (`raw/source.mp4`, `assets/voiceover.mp3`, `assets/captions.ass`, `final/ready_to_upload.mp4`) yang di-escape (`escapeFilterPath`) sehingga aman untuk root yang mengandung spasi dan `&`.
- **Streaming:** `-progress pipe:1 -nostats`; event `render.progress` (percent, seconds, totalSeconds, elapsedMs), log stderr via `produce.log`, `render.encoder.probe`, `render.attempt`.
- Output sementara `.render-<pid>-<time>.mp4` di folder `final/` lalu di-rename atomik ke `ready_to_upload.mp4` setelah sukses.

### 6.4 `producer.js`
- Lock per job (`activeProductions` Map) mencegah dua langkah berjalan bersamaan pada job sama.
- Validasi status & file mentah/voiceover sebelum langkah; error validasi tidak mengubah status, error saat eksekusi menandai `FAILED`.
- Setiap langkah memanggil `syncSheets()`: `sheets.syncJob()` (tab `ContentQueue` 30 kolom) + `sheets.documentScrape()` (tab `ScrapeDocumentation` 15 kolom / fallback). Bila belum terkonfigurasi → `sheets_fallback.json` di-upsert dan warning dikembalikan.
- Field state baru: `script_text`, `script_segments`, `captions_cues`, `script_model`, `script_attempts`, `script_generated_at`, `script_edited`, `naskah_path`, `script_json_path`, `voiceover_duration_seconds`, `voiceover_voice_id`, `voiceover_model_id`, `voiceover_bytes`, `voiceover_generated_at`, `render_subtitle_type`, `render_subtitle_path`, `render_bgm_used`.

---

## 7. Event SSE

| Event | Kapan |
| --- | --- |
| `produce.step` | `{ jobId, step: script\|voiceover\|captions\|render, status: queued\|started\|completed\|failed, detail }` |
| `produce.log` | Log Gemini/ElevenLabs/FFmpeg real-time |
| `produce.started` / `produce.completed` / `produce.failed` | Awal/akhir pipeline penuh & kegagalan |
| `produce.script.ready` / `produce.voiceover.ready` / `produce.render.ready` | Artefak tiap langkah siap |
| `render.encoder.probe` | Hasil uji runtime encoder |
| `render.attempt` | Hasil tiap percobaan encoder saat render |
| `render.queued` / `render.started` / `render.finished` | Dari `renderQueue` |
| `render.progress` | Progress FFmpeg (`percent`, `seconds`, `totalSeconds`, `elapsedMs`) |
| `job.created` / `job.updated` | Perubahan state job |

---

## 8. Hasil Pengujian

### 8.1 Test otomatis
`npm test` → **27 pass, 0 fail** (22 test lama + 5 test `test/module2.test.js`):

1. Preset Fase 3 lengkap & terpisah sesuai guardrail.
2. Argumen FFmpeg: zoom 1112×1978→crop 1080×1920, eq, loudnorm, BGM `amix`, SRT `force_style`, AV1 ditolak, prioritas subtitle ASS→SRT.
3. Gemini: format lama tetap didukung; JSON tidak valid di-retry maks 2x lalu sukses; selalu invalid berhenti di 3 percobaan.
4. ElevenLabs: parameter preset terkirim benar; 401 → `ELEVENLABS_AUTH_ERROR` tanpa retry; 402 → `ELEVENLABS_QUOTA_EXCEEDED` tanpa retry; 429 → retry lalu sukses.
5. Producer modular: `script` → `SCRIPT_READY` (file artefak, `queue.db.json`, fallback Sheets), validasi langkah, `PATCH` manual regenerate caption tanpa memanggil Gemini, payload kosong ditolak.

### 8.2 Render sampel live
Folder job: `media/asset/sesi(25.12.2026)/Tes-Modul-1-Zoo-Video-Pendek/`.

| Parameter | Hasil |
| --- | --- |
| Video sumber | `raw/source.mp4` — 19,06 dtk (MP4, 320×240, AV1+AAC) |
| Voiceover dummy | `assets/voiceover.mp3` — 21,50 dtk (sine 220 Hz) |
| Subtitle dummy | 3 cue ASS + SRT, 0–21,4 dtk |
| Probe encoder | `h264_nvenc` tersedia (±1,2–1,3 dtk), `libx264` tersedia |
| Encoder dipakai | `h264_nvenc` — attempts `[{ encoder: "h264_nvenc", ok: true }]` |
| Waktu render | ±4,3 dtk (total ±5,6 dtk termasuk probe) |
| Output | `final/ready_to_upload.mp4` — **13.530.643 bytes (±12,90 MB)** |
| Video | H.264 High, `yuv420p`, **1080×1920**, 30 fps, 658 frame |
| Audio | AAC LC, **48.000 Hz**, stereo, ±190 kbps |
| Durasi final | **21,93 dtk** (video sumber di-loop; mengikuti voiceover 21,5 dtk) |
| Subtitle | Ter-burn-in dari `assets/captions.ass`; tidak ada stream subtitle terpisah; frame dtk ke-3 menampilkan “Hook affiliate yang bikin penasaran” putih tebal + outline hitam |
| Metadata | Hanya `language=und` per stream + `major_brand=isom`, `minor_version=512`, `compatible_brands=isomiso2avc1mp41`; tidak ada encoder/handler_name/title/comment/creation_time |
| SSE | `render.encoder.probe` ×2, `render.progress` ×7 (berakhir 100%) |

### 8.3 Verifikasi BGM + fallback SRT (live, folder sementara)
- Input: raw 1,2 dtk, voice 2,5 dtk, `assets/bgm.mp3` 1,0 dtk, hanya `assets/captions.srt` (tanpa `.ass`).
- Hasil: `h264_nvenc` sukses, `subtitle: srt`, `bgm: assets/bgm.mp3` terpakai, output 2,5 dtk (2.131.681 bytes), `yuv420p` 1080×1920, AAC 48 kHz — semua check lulus. Folder sementara sudah dibersihkan.

### 8.4 Validasi route pada API berjalan
- `POST /api/produce/tidak-ada/script` → `404 JOB_NOT_FOUND`
- `PATCH /api/produce/:id/script` body kosong → `400 EMPTY_SCRIPT`
- `POST /api/produce/:id/render` saat status `DOWNLOADED` → `409 INVALID_JOB_STATUS`
- `POST /api/produce/:id/voiceover` saat status `DOWNLOADED` → `409 INVALID_JOB_STATUS`
- State job tidak berubah oleh panggilan validasi tersebut.

---

## 9. Catatan Operasional & Batasan

- **Kunci API:** `GEMINI_API_KEY` dan `ELEVENLABS_API_KEY` di `.env` masih kosong saat dokumentasi dibuat. Langkah Gemini/ElevenLabs live belum diuji dengan kunci asli; pemanggilan akan gagal dengan `*_NOT_CONFIGURED` (400) dan Production Studio menampilkan peringatan. Isi kunci lalu restart API.
- **Google Sheets:** masih mode fallback lokal (`data/state/sheets_fallback.json`); alur tulis `googleapis` ke tab `ContentQueue` & `ScrapeDocumentation` belum diuji dengan kredensial asli.
- **Job sampel:** status di `queue.db.json` tetap `DOWNLOADED` (render sampel dipanggil langsung ke layanan). Folder job kini berisi artefak dummy (`assets/naskah.txt`, `script.json`, `captions.ass`, `captions.srt`, `voiceover.mp3`, `final/ready_to_upload.mp4`). Menjalankan produksi penuh dari UI akan menimpa artefak tersebut dengan hasil asli.
- **BGM otomatis:** jika `assets/bgm.mp3` ada di folder job, BGM otomatis di-mix (volume 0.12, loop). Hapus/rename file bila tidak diinginkan.
- **Probe encoder** di-cache per proses; restart API untuk probe ulang paksa. Render tetap fallback ke `libx264` bila `h264_nvenc` gagal saat encode.
- **AV1:** hanya dilarang untuk encoder output; video sumber bisa saja ber-codec AV1 dalam container MP4 (seperti video sampel) dan tetap dapat didekode.
- **Antrean:** hanya 1 render aktif; job lain menunggu di `renderQueue` (status `pending` terlihat di `/api/status`).
- **Server dev** (`npm run dev`, Web `http://127.0.0.1:5173`; API `http://127.0.0.1:4000` sejak Fase 4 — sebelumnya 3001) dijalankan di latar belakang dan di-rebuild UI-nya. Catatan: sejak Fase 4, UI diganti dashboard 4 tab; lihat [`FASE-4-DASHBOARD-WEB-MODUL-3.md`](./FASE-4-DASHBOARD-WEB-MODUL-3.md).

---

## 10. Cara Menguji Ulang

```powershell
# 1) Semua test otomatis
npm test

# 2) Jalankan API + UI
npm run dev
# UI   : http://127.0.0.1:5173
# Health: http://127.0.0.1:4000/api/health

# 3) Langkah modular (contoh PowerShell) — port API 4000 (Fase 4)
$id = "7d9e7d38-b147-4884-bb84-07e956e7d1d8"
Invoke-RestMethod -Method POST  -Uri "http://127.0.0.1:4000/api/produce/$id/script" -ContentType 'application/json' -Body '{"topic":"promo"}'
Invoke-RestMethod -Method PATCH -Uri "http://127.0.0.1:4000/api/produce/$id/script" -ContentType 'application/json' -Body '{"script_text":"Naskah manual..."}'
Invoke-RestMethod -Method POST  -Uri "http://127.0.0.1:4000/api/produce/$id/voiceover"
Invoke-RestMethod -Method POST  -Uri "http://127.0.0.1:4000/api/produce/$id/render"
Invoke-RestMethod -Method POST  -Uri "http://127.0.0.1:4000/api/produce/$id/all"

# 4) Cek state & fallback
Get-Content 'data\state\queue.db.json' -Raw
Get-Content 'data\state\sheets_fallback.json' -Raw
```

> Catatan: endpoint `script`/`voiceover`/`all` membutuhkan `GEMINI_API_KEY` / `ELEVENLABS_API_KEY`. `PATCH .../script` dan `POST .../render` dapat diuji tanpa kunci selama naskah, subtitle, dan `voiceover.mp3` tersedia.
