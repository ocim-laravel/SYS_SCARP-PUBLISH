import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const stamp = `${process.pid}-${Date.now()}`;
const sandbox = path.join(projectRoot, 'data', 'temp', `test-module1-${stamp}`);

// Atur env SEBELUM modul env.js diimpor (setiap file test berjalan di proses terpisah).
process.env.STATE_DIR = path.join(sandbox, 'state');
process.env.GOOGLE_SHEETS_ID = '';
process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(sandbox, 'tidak-ada-credentials.json');

const { env } = await import('../src/config/env.js');
const {
  appendUniqueSuffix,
  buildPathRecord,
  ensureJobFolders,
  getSessionFolder,
  getSessionKey,
  sanitizeFolderName,
  sanitizeTitle
} = await import('../src/utils/pathSanitizer.js');
const {
  extractVideoMetadata,
  isRetryableNetworkError,
  withRetry
} = await import('../src/services/ytdlp.js');
const sheets = await import('../src/services/sheets.js');

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

test('pathSanitizer: emoji & karakter ilegal Windows dibuang, panjang maksimal 60 karakter', () => {
  const result = sanitizeFolderName('Promo 🔥 Diskon 50%: "Spesial" <2026> | Episode?* & ' + 'x'.repeat(100));
  assert.ok(!/[\u{1F300}-\u{1FAFF}\uFE0F]/u.test(result), 'emoji harus hilang');
  assert.ok(!/[<>:"/\\|?*&]/.test(result), 'karakter ilegal Windows harus hilang');
  assert.ok(Array.from(result).length <= 60);
  assert.ok(result.startsWith('Promo-Diskon-50-Spesial-2026-Episode'));

  // maxLength di atas 60 tetap dipaksa 60.
  assert.equal(Array.from(sanitizeTitle('a'.repeat(200), { maxLength: 999 })).length, 60);
  assert.equal(sanitizeFolderName('CON'), 'video-CON');
  assert.equal(sanitizeFolderName('LPT9.txt'), 'video-LPT9.txt');
  assert.equal(sanitizeFolderName('🔥🔥🔥', { fallback: 'video-id123' }), 'video-id123');
  assert.equal(sanitizeFolderName('...', { fallback: '' }), 'video');

  const suffixed = appendUniqueSuffix('Judul Video Panjang Sekali 🔥 lagi dan lagi', 'dQw4w9WgXcQ', 60);
  assert.ok(Array.from(suffixed).length <= 60);
  assert.ok(suffixed.endsWith('-dQw4w9WgXcQ'));
});

test('pathSanitizer: sesi(DD.MM.YYYY) dan struktur raw/assets/final + path ganda', () => {
  assert.equal(getSessionKey(new Date(2026, 11, 25)), '25.12.2026');
  assert.equal(getSessionFolder('25.12.2026'), 'sesi(25.12.2026)');
  assert.equal(getSessionFolder(new Date(2026, 0, 5)), 'sesi(05.01.2026)');

  const mediaBaseDir = path.join(sandbox, 'media', 'asset');
  const sessionFolder = 'sesi(25.12.2026)';
  const jobFolder = sanitizeFolderName('Judul 🔥 Uji: Folder?');

  const folders = ensureJobFolders({ mediaBaseDir, sessionFolder, jobFolder });
  assert.ok(fs.statSync(folders.rawDir).isDirectory());
  assert.ok(fs.statSync(folders.assetsDir).isDirectory());
  assert.ok(fs.statSync(folders.finalDir).isDirectory());
  assert.equal(folders.rawDir, path.join(mediaBaseDir, sessionFolder, jobFolder, 'raw'));
  assert.equal(folders.infoJsonPath, path.join(folders.rawDir, 'info.json'));
  assert.ok(!/[<>:"/\\|?*]/.test(jobFolder));

  const rawFile = path.join(folders.rawDir, 'source.mp4');
  fs.writeFileSync(rawFile, 'video-palsu');
  const record = buildPathRecord(env.projectRoot, rawFile);
  assert.equal(record.local_path, path.resolve(rawFile));
  assert.ok(path.isAbsolute(record.local_path));
  assert.ok(record.relative_path.startsWith('data/temp/test-module1-'));
  assert.ok(record.relative_path.endsWith(`/${sessionFolder}/${jobFolder}/raw/source.mp4`));
  assert.ok(!record.relative_path.includes('\\'), 'relative_path memakai separator /');
});

test('ytdlp: extractVideoMetadata memetakan platform, judul, caption, likes, comments, views', () => {
  const info = {
    id: 'vid-123',
    title: 'Judul Asli 🔥',
    description: 'Caption lengkap video sumber',
    like_count: 1500,
    comment_count: 42,
    view_count: 987654,
    extractor_key: 'Youtube',
    duration: 19.6,
    channel: 'Kreator Uji',
    webpage_url: 'https://www.youtube.com/watch?v=vid-123'
  };
  const tanpaCustom = extractVideoMetadata(info, {});
  assert.equal(tanpaCustom.platform, 'youtube');
  assert.equal(tanpaCustom.source_video_id, 'vid-123');
  assert.equal(tanpaCustom.original_title, 'Judul Asli 🔥');
  assert.equal(tanpaCustom.custom_title, 'Judul Asli 🔥');
  assert.equal(tanpaCustom.title, 'Judul Asli 🔥');
  assert.equal(tanpaCustom.caption_src, 'Caption lengkap video sumber');
  assert.equal(tanpaCustom.likes, 1500);
  assert.equal(tanpaCustom.comments, 42);
  assert.equal(tanpaCustom.views, 987654);
  assert.equal(tanpaCustom.duration_seconds, 19.6);

  const denganCustom = extractVideoMetadata(info, { customTitle: 'Judul Custom' });
  assert.equal(denganCustom.title, 'Judul Custom');
  assert.equal(denganCustom.custom_title, 'Judul Custom');
  assert.equal(denganCustom.original_title, 'Judul Asli 🔥');

  // Nilai tidak tersedia -> 0, tidak pernah NaN.
  const kosong = extractVideoMetadata({ id: 'x', extractor_key: 'TikTok', title: 'T' });
  assert.equal(kosong.platform, 'tiktok');
  assert.equal(kosong.likes, 0);
  assert.equal(kosong.comments, 0);
  assert.equal(kosong.views, 0);
});

test('ytdlp: retry otomatis maksimal 2 kali hanya untuk timeout/jaringan', async () => {
  assert.equal(isRetryableNetworkError({ code: 'ETIMEDOUT' }), true);
  assert.equal(isRetryableNetworkError({ message: 'ERROR: Read timed out' }), true);
  assert.equal(isRetryableNetworkError({ stderr: 'HTTP Error 503: Service Unavailable' }), true);
  assert.equal(isRetryableNetworkError({ message: 'ERROR: Video unavailable', code: 'YTDLP_EXIT' }), false);

  const warns = [];
  const fakeLog = { warn: (message, meta) => warns.push({ message, meta }) };

  let timeoutAttempts = 0;
  const timeoutError = () => Object.assign(new Error('Read timed out'), { code: 'ETIMEDOUT' });
  const timeoutResult = await withRetry('Uji timeout', async () => {
    timeoutAttempts += 1;
    if (timeoutAttempts < 3) throw timeoutError();
    return 'ok';
  }, { maxRetries: 2, retryDelayMs: 0, log: fakeLog, ctx: { url: 'https://contoh.test/v' } });
  assert.equal(timeoutResult.attempts, 3, '1 percobaan awal + 2 retry');
  assert.equal(timeoutResult.value, 'ok');
  assert.equal(warns.length, 2);
  assert.equal(warns[0].meta.eventType, 'scrape.retry');
  assert.equal(warns[0].meta.attempt, 1);
  assert.equal(warns[1].meta.attempt, 2);

  // Gagal terus -> berhenti setelah 2 retry (total 3 percobaan), error diteruskan.
  let alwaysAttempts = 0;
  await assert.rejects(() => withRetry('Uji selalu timeout', async () => {
    alwaysAttempts += 1;
    throw timeoutError();
  }, { maxRetries: 2, retryDelayMs: 0, log: fakeLog, ctx: {} }), /Read timed out/);
  assert.equal(alwaysAttempts, 3);

  // Error non-retryable tidak di-retry.
  let nonRetryAttempts = 0;
  await assert.rejects(() => withRetry('Uji non-retry', async () => {
    nonRetryAttempts += 1;
    throw Object.assign(new Error('ERROR: Video unavailable'), { code: 'YTDLP_EXIT' });
  }, { maxRetries: 2, retryDelayMs: 0, log: fakeLog, ctx: {} }), /Video unavailable/);
  assert.equal(nonRetryAttempts, 1);
});

test('sheets: tanpa kredensial tidak crash, dokumentasi 15 kolom masuk sheets_fallback.json dengan status DOWNLOADED', async () => {
  assert.equal(sheets.isConfigured().configured, false);

  const columns = [...sheets.SCRAPE_DOC_COLUMNS];
  assert.deepEqual(columns, [
    'job_id', 'timestamp', 'sesi_folder', 'platform', 'source_url', 'custom_title', 'caption_src',
    'likes', 'comments', 'views', 'relative_path', 'local_path', 'final_video_path', 'status', 'notes'
  ]);

  const job = {
    id: 'job-uji-fallback-1',
    downloaded_at: '2026-12-25T05:00:00.000Z',
    session_folder: 'sesi(25.12.2026)',
    source_platform: 'youtube',
    source_url: 'https://www.youtube.com/watch?v=contoh',
    custom_title: 'Judul Uji',
    caption_src: 'Deskripsi lengkap',
    likes: 10,
    comments: 2,
    views: 300,
    relative_path: 'media/asset/sesi(25.12.2026)/Judul-Uji/raw/source.mp4',
    local_path: path.join(env.mediaBaseDir, 'sesi(25.12.2026)', 'Judul-Uji', 'raw', 'source.mp4'),
    final_video_path: '',
    status: 'DOWNLOADED',
    notes: 'file: raw/source.mp4'
  };

  const doc = sheets.buildScrapeDoc(job);
  assert.deepEqual(Object.keys(doc), columns);
  assert.equal(doc.status, 'DOWNLOADED');

  const first = await sheets.documentScrape(job);
  assert.equal(first.synced, false);
  assert.equal(first.mode, 'local-fallback');
  assert.equal(first.fallbackPath, sheets.fallbackFilePath());
  assert.ok(first.reason.includes('GOOGLE_SHEETS_ID'));

  const file = sheets.fallbackFilePath();
  assert.ok(file.startsWith(env.stateDir), 'fallback harus di data/state (STATE_DIR)');
  assert.ok(fs.existsSync(file));

  let store = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(store.columns, columns);
  assert.equal(store.rows.length, 1);
  assert.deepEqual(Object.keys(store.rows[0]), columns);
  assert.equal(store.rows[0].job_id, job.id);
  assert.equal(store.rows[0].status, 'DOWNLOADED');
  assert.equal(store.rows[0].platform, 'youtube');
  assert.equal(store.rows[0].likes, 10);
  assert.equal(store.rows[0].local_path, job.local_path);

  // Upsert berdasarkan job_id: pemanggilan ulang tidak menggandakan baris.
  const second = await sheets.documentScrape({ ...job, views: 999 });
  assert.equal(second.synced, false);
  store = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].views, 999);

  const local = sheets.readFallbackDocs();
  assert.equal(local.rows.length, 1);
  assert.equal(local.rows[0].job_id, job.id);
});
