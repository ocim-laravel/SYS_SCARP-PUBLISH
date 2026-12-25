import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const stamp = `${process.pid}-${Date.now()}`;
const sandbox = path.join(projectRoot, 'data', 'temp', `test-fase4-${stamp}`);

// Env harus diatur SEBELUM modul env.js diimpor.
process.env.STATE_DIR = path.join(sandbox, 'state');
process.env.MEDIA_BASE_DIR = path.join(sandbox, 'media', 'asset');
process.env.PRESETS_PATH = path.join(sandbox, 'presets.json');
process.env.SCHEDULE_CONFIG_PATH = path.join(sandbox, 'schedule.json');
process.env.GOOGLE_SHEETS_ID = '';
process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(sandbox, 'tidak-ada.json');
process.env.GEMINI_API_KEY = '';
process.env.ELEVENLABS_API_KEY = '';
process.env.ELEVENLABS_VOICE_ID = '';

fs.mkdirSync(sandbox, { recursive: true });
fs.copyFileSync(path.join(projectRoot, 'config', 'presets.json'), process.env.PRESETS_PATH);
fs.copyFileSync(path.join(projectRoot, 'config', 'schedule.json'), process.env.SCHEDULE_CONFIG_PATH);

const { createApp } = await import('../src/app.js');
const publishRoutes = (await import('../src/routes/publish.js')).default;
const { loadPreset } = await import('../src/services/ffmpeg.js');
const { stateStore } = await import('../src/services/stateStore.js');
const {
  computeNextScheduleSlot,
  loadScheduleConfig,
  normalizePlatforms
} = await import('../src/services/scheduler.js');
const {
  validateElevenLabsPatch,
  updateElevenLabsPreset
} = await import('../src/services/settings.js');
const { resolveMediaFile, sanitizeMediaRelative } = await import('../src/utils/media.js');
const { sheets } = await import('../src/services/sheets.js');

const scheduleConfig = loadScheduleConfig();
const app = createApp({ extraRouters: [publishRoutes] });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function catchUpJob(id, scheduleAt, runId) {
  return { id, status: 'SCHEDULED', schedule_at: scheduleAt, schedule_mode: 'catch-up', schedule_run_id: runId };
}

async function apiJson(pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

// ---------------------------------------------------------------------------
// Konfigurasi & scheduler
// ---------------------------------------------------------------------------
test('config/schedule.json & accounts.example.json: struktur valid sesuai Fase 4', () => {
  const schedule = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config', 'schedule.json'), 'utf8'));
  assert.ok(Array.isArray(schedule.timeSlots) && schedule.timeSlots.length >= 3);
  assert.equal(schedule.timezone, 'Asia/Jakarta');
  assert.equal(schedule.catchUp.minGapMinutes, 15);
  assert.equal(schedule.catchUp.maxGapMinutes, 30);
  assert.ok(schedule.catchUp.maxGapMinutes > schedule.catchUp.minGapMinutes);
  assert.equal(schedule.catchUp.enabled, true);
  assert.deepEqual(schedule.platforms.map((item) => item.id), ['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro']);

  const accounts = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config', 'accounts.example.json'), 'utf8'));
  assert.ok(Array.isArray(accounts.accounts) && accounts.accounts.length >= 1);
  const first = accounts.accounts[0];
  assert.ok(first.id && first.niche && first.platforms);
  for (const platform of ['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro']) {
    assert.ok(Object.prototype.hasOwnProperty.call(first.platforms, platform));
  }

  assert.equal(scheduleConfig.warnings.length, 0);
  assert.deepEqual(scheduleConfig.timeSlots, ['07:00', '11:30', '16:30', '20:00']);
  assert.deepEqual(scheduleConfig.defaultPlatforms, ['tiktok_affiliate', 'ig_reels', 'youtube_shorts']);
});

test('scheduler: catch-up mulai dari now+5 menit, jeda acak 15-30 menit, lalu kembali ke jam tayang', () => {
  // 02:00 UTC = 09:00 WIB; jam tayang berikutnya 11:30 WIB (150 menit lagi).
  const now = new Date('2026-12-25T02:00:00.000Z');

  const first = computeNextScheduleSlot({ config: scheduleConfig, now, jobs: [], random: () => 0, runIdFactory: () => 'run-1' });
  assert.equal(first.mode, 'catch-up');
  assert.equal(first.runId, 'run-1');
  assert.equal(first.scheduleAt, '2026-12-25T02:05:00.000Z'); // 09:05 WIB
  assert.equal(first.nextPreferredAt, '2026-12-25T04:30:00.000Z'); // 11:30 WIB

  const jobs = [catchUpJob('a', first.scheduleAt, 'run-1')];

  const secondMin = computeNextScheduleSlot({ config: scheduleConfig, now, jobs, random: () => 0 });
  assert.equal(secondMin.mode, 'catch-up');
  assert.equal(secondMin.runId, 'run-1');
  assert.equal(secondMin.gapMinutes, 15);
  assert.equal(secondMin.scheduleAt, '2026-12-25T02:20:00.000Z'); // 09:20 WIB

  const secondMax = computeNextScheduleSlot({ config: scheduleConfig, now, jobs, random: () => 0.999999 });
  assert.equal(secondMax.gapMinutes, 30);
  assert.equal(secondMax.scheduleAt, '2026-12-25T02:35:00.000Z'); // 09:35 WIB

  // Run berisi 4 item (09:05, 09:20, 09:35, 09:50) -> item ke-5 kembali ke jam tayang 11:30 WIB.
  const fullRun = [
    catchUpJob('a', '2026-12-25T02:05:00.000Z', 'run-1'),
    catchUpJob('b', '2026-12-25T02:20:00.000Z', 'run-1'),
    catchUpJob('c', '2026-12-25T02:35:00.000Z', 'run-1'),
    catchUpJob('d', '2026-12-25T02:50:00.000Z', 'run-1')
  ];
  const fifth = computeNextScheduleSlot({ config: scheduleConfig, now, jobs: fullRun, random: () => 0 });
  assert.equal(fifth.mode, 'slot');
  assert.equal(fifth.runId, null);
  assert.equal(fifth.scheduleAt, '2026-12-25T04:30:00.000Z'); // 11:30 WIB

  // Item ke-6 -> jam tayang berikutnya 16:30 WIB (karena 11:30 sudah terpakai).
  const sixth = computeNextScheduleSlot({
    config: scheduleConfig,
    now,
    jobs: [...fullRun, { id: 'e', status: 'SCHEDULED', schedule_at: fifth.scheduleAt, schedule_mode: 'slot' }],
    random: () => 0
  });
  assert.equal(sixth.mode, 'slot');
  assert.equal(sixth.scheduleAt, '2026-12-25T09:30:00.000Z'); // 16:30 WIB
});

test('scheduler: dekat jam tayang langsung pakai slot; catch-up nonaktif selalu pakai jam tayang', () => {
  // 04:00 UTC = 11:00 WIB -> 11:30 WIB hanya 30 menit lagi (<= trigger 60 menit).
  const near = computeNextScheduleSlot({ config: scheduleConfig, now: new Date('2026-12-25T04:00:00.000Z'), jobs: [] });
  assert.equal(near.mode, 'slot');
  assert.equal(near.scheduleAt, '2026-12-25T04:30:00.000Z');

  // Jam tayang 11:30 sudah terpakai jadwal manual -> 16:30 WIB.
  const occupied = computeNextScheduleSlot({
    config: scheduleConfig,
    now: new Date('2026-12-25T04:00:00.000Z'),
    jobs: [{ id: 'x', status: 'SCHEDULED', schedule_at: '2026-12-25T04:30:00.000Z', schedule_mode: 'manual' }]
  });
  assert.equal(occupied.mode, 'slot');
  assert.equal(occupied.scheduleAt, '2026-12-25T09:30:00.000Z');

  // Catch-up dimatikan -> 09:00 WIB langsung ke 11:30 WIB.
  const disabled = { ...scheduleConfig, catchUp: { ...scheduleConfig.catchUp, enabled: false } };
  const slot = computeNextScheduleSlot({ config: disabled, now: new Date('2026-12-25T02:00:00.000Z'), jobs: [] });
  assert.equal(slot.mode, 'slot');
  assert.equal(slot.scheduleAt, '2026-12-25T04:30:00.000Z');

  // Setelah jam tayang terakhir (20:05 WIB) -> catch-up mulai 20:10 WIB sebelum 07:00 WIB besok.
  const late = computeNextScheduleSlot({
    config: scheduleConfig,
    now: new Date('2026-12-25T13:05:00.000Z'),
    jobs: [],
    runIdFactory: () => 'run-late'
  });
  assert.equal(late.mode, 'catch-up');
  assert.equal(late.scheduleAt, '2026-12-25T13:10:00.000Z'); // 20:10 WIB
  assert.equal(late.nextPreferredAt, '2026-12-26T00:00:00.000Z'); // besok 07:00 WIB
});

test('normalizePlatforms: alias populer, duplikat, dan platform tak dikenal', () => {
  const catalog = scheduleConfig.platforms;
  assert.deepEqual(
    normalizePlatforms(['tiktok', 'IG Reels', 'yt', 'facebook', 'TikTok Affiliate'], { catalog, strict: true }),
    ['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro']
  );
  assert.deepEqual(normalizePlatforms('ig, youtube', { catalog, strict: true }), ['ig_reels', 'youtube_shorts']);
  assert.deepEqual(normalizePlatforms(undefined, { fallback: ['tiktok'], catalog }), ['tiktok_affiliate']);
  assert.deepEqual(normalizePlatforms([], { fallback: ['tiktok'], catalog }), []);
  assert.throws(
    () => normalizePlatforms(['tiktok', 'snapchat'], { catalog, strict: true }),
    (error) => error.code === 'INVALID_PLATFORM'
  );
});

// ---------------------------------------------------------------------------
// Settings: editor preset ElevenLabs & media helper
// ---------------------------------------------------------------------------
test('settings: update preset ElevenLabs tervalidasi & mempertahankan field lain di presets.json', () => {
  const draft = path.join(sandbox, 'presets-edit-test.json');
  fs.copyFileSync(process.env.PRESETS_PATH, draft);

  assert.throws(() => validateElevenLabsPatch({}), (error) => error.code === 'EMPTY_PRESET_UPDATE');
  assert.throws(() => validateElevenLabsPatch({ stability: 1.5 }), (error) => error.code === 'INVALID_PRESET_VALUE');
  assert.throws(() => validateElevenLabsPatch({ similarityBoost: -0.1 }), (error) => error.code === 'INVALID_PRESET_VALUE');
  assert.throws(() => validateElevenLabsPatch({ voiceId: 'nama voice salah!' }), (error) => error.code === 'INVALID_VOICE_ID');
  assert.throws(() => validateElevenLabsPatch({ useSpeakerBoost: 'ya' }), (error) => error.code === 'INVALID_PRESET_VALUE');

  const result = updateElevenLabsPreset(
    { voice_id: 'VoiceBaru_01', stability: 0.65, similarity_boost: 0.82, style: 0.15, useSpeakerBoost: false },
    { presetPath: draft }
  );
  assert.deepEqual(result.changed.sort(), ['similarityBoost', 'stability', 'style', 'useSpeakerBoost', 'voiceId']);
  assert.equal(result.elevenlabs.voiceId, 'VoiceBaru_01');
  assert.equal(result.elevenlabs.stability, 0.65);
  assert.equal(result.elevenlabs.similarityBoost, 0.82);
  assert.equal(result.elevenlabs.useSpeakerBoost, false);

  const saved = JSON.parse(fs.readFileSync(draft, 'utf8'));
  assert.equal(saved.elevenlabs.voiceId, 'VoiceBaru_01');
  assert.equal(saved.elevenlabs.modelId, 'eleven_multilingual_v2');
  assert.equal(saved.elevenlabs.outputFormat, 'mp3_44100_128');
  assert.equal(saved.encoders.h264_nvenc.preset, 'p4');
  assert.equal(saved.audio.normalization.filter, 'loudnorm');

  const reloaded = loadPreset(draft);
  assert.equal(reloaded.elevenlabs.stability, 0.65);
  assert.equal(reloaded.elevenlabs.similarityBoost, 0.82);

  // Voice id kosong = kembali ke voice otomatis (.env / premade).
  const cleared = updateElevenLabsPreset({ voiceId: '' }, { presetPath: draft });
  assert.equal(cleared.elevenlabs.voiceId, '');
});

test('media helper: path relatif aman, traversal & drive absolut ditolak', () => {
  assert.equal(sanitizeMediaRelative('sesi(25.12.2026)/Judul/raw/source.mp4'), 'sesi(25.12.2026)/Judul/raw/source.mp4');
  assert.equal(sanitizeMediaRelative('media/asset/sesi(25.12.2026)/a.mp4'), 'sesi(25.12.2026)/a.mp4');
  assert.equal(sanitizeMediaRelative('sesi(25.12.2026)\\Judul\\raw\\source.mp4'), 'sesi(25.12.2026)/Judul/raw/source.mp4');
  assert.equal(sanitizeMediaRelative('sesi(25.12.2026)/Judul%20Tes/final/ready_to_upload.mp4'), 'sesi(25.12.2026)/Judul Tes/final/ready_to_upload.mp4');

  for (const unsafe of ['../package.json', 'sesi/../../rahasia.txt', 'D:\\Windows\\win.ini', 'C:/Windows/win.ini', 'sesi/a\0b.mp4']) {
    assert.throws(() => sanitizeMediaRelative(unsafe), (error) => ['UNSAFE_PATH', 'INVALID_MEDIA_PATH'].includes(error.code), unsafe);
  }

  const fileDir = path.join(process.env.MEDIA_BASE_DIR, 'sesi(25.12.2026)', 'Job-Media');
  fs.mkdirSync(fileDir, { recursive: true });
  fs.writeFileSync(path.join(fileDir, 'audio.mp3'), 'dummy');
  const resolved = resolveMediaFile('sesi(25.12.2026)/Job-Media/audio.mp3');
  assert.equal(resolved.mime, 'audio/mpeg');
  assert.equal(resolved.relative, 'sesi(25.12.2026)/Job-Media/audio.mp3');
  assert.throws(() => resolveMediaFile('sesi(25.12.2026)/Job-Media/tidak-ada.mp4'), (error) => error.code === 'MEDIA_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// Integrasi HTTP: publish/ready, schedule, mark-posted, media streaming, settings
// ---------------------------------------------------------------------------
const jobId = '11111111-2222-4333-8444-555555555555';
const jobFolder = path.join(process.env.MEDIA_BASE_DIR, 'sesi(25.12.2026)', 'Job-Tes-Fase-4');
const finalFile = path.join(jobFolder, 'final', 'ready_to_upload.mp4');
const rawFile = path.join(jobFolder, 'raw', 'source.mp4');

test('HTTP publish: ready -> schedule (auto catch-up) -> mark-posted, tersimpan di queue.db.json + fallback Sheets', async () => {
  fs.mkdirSync(path.dirname(finalFile), { recursive: true });
  fs.mkdirSync(path.dirname(rawFile), { recursive: true });
  fs.writeFileSync(finalFile, Buffer.from('0123456789abcdefghij'));
  fs.writeFileSync(rawFile, Buffer.from('raw-video-bytes'));
  stateStore.upsertJob({
    id: jobId,
    title: 'Job Tes Fase 4',
    source_platform: 'youtube',
    status: 'EDITED',
    naskah: 'Naskah affiliate siap tempel.',
    script_text: 'Naskah affiliate siap tempel.',
    final_video_path: finalFile,
    relative_path: 'media/asset/sesi(25.12.2026)/Job-Tes-Fase-4/raw/source.mp4',
    local_path: rawFile,
    rendered_at: new Date().toISOString(),
    publish_attempts: 0,
    target_platforms: []
  });

  const readyBefore = await apiJson('/api/publish/ready');
  assert.equal(readyBefore.status, 200);
  assert.equal(readyBefore.data.source, 'queue.db.json');
  assert.equal(readyBefore.data.counts.ready, 1);
  assert.equal(readyBefore.data.ready[0].id, jobId);
  assert.equal(readyBefore.data.config.catchUp.minGapMinutes, 15);
  assert.equal(readyBefore.data.config.catchUp.maxGapMinutes, 30);
  assert.deepEqual(readyBefore.data.platforms.map((item) => item.id), ['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro']);

  // Platform kosong eksplisit -> 400.
  const emptyPlatforms = await apiJson(`/api/publish/${jobId}/schedule`, { method: 'POST', body: { platforms: [] } });
  assert.equal(emptyPlatforms.status, 400);
  assert.equal(emptyPlatforms.data.error.code, 'PLATFORMS_REQUIRED');

  // Platform tidak dikenal -> 400.
  const badPlatform = await apiJson(`/api/publish/${jobId}/schedule`, { method: 'POST', body: { platforms: ['snapchat'] } });
  assert.equal(badPlatform.status, 400);
  assert.equal(badPlatform.data.error.code, 'INVALID_PLATFORM');

  // Jadwal manual di masa lalu -> 400.
  const pastSchedule = await apiJson(`/api/publish/${jobId}/schedule`, { method: 'POST', body: { scheduleAt: '2020-01-01T00:00:00Z' } });
  assert.equal(pastSchedule.status, 400);
  assert.equal(pastSchedule.data.error.code, 'INVALID_SCHEDULE_AT');

  // Jadwalkan otomatis (tanpa scheduleAt) -> status SCHEDULED + slot dari config/schedule.json.
  const scheduled = await apiJson(`/api/publish/${jobId}/schedule`, {
    method: 'POST',
    body: { platforms: ['tiktok', 'IG Reels'] }
  });
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.data.job.status, 'SCHEDULED');
  assert.ok(['catch-up', 'slot'].includes(scheduled.data.schedule.mode));
  assert.ok(Date.parse(scheduled.data.job.schedule_at) > Date.now());
  assert.deepEqual(scheduled.data.job.target_platforms, ['tiktok_affiliate', 'ig_reels']);
  assert.equal(scheduled.data.sheets.synced, false); // Sheets belum dikonfigurasi -> fallback lokal
  assert.ok(scheduled.data.documentation.fallbackPath.endsWith('sheets_fallback.json'));

  const queueOnDisk = JSON.parse(fs.readFileSync(stateStore.files.queue, 'utf8'));
  assert.equal(queueOnDisk.jobs.find((job) => job.id === jobId).status, 'SCHEDULED');
  const fallbackOnDisk = JSON.parse(fs.readFileSync(sheets.fallbackFilePath(), 'utf8'));
  assert.equal(fallbackOnDisk.rows.find((row) => row.job_id === jobId).status, 'SCHEDULED');

  const readyAfterSchedule = await apiJson('/api/publish/ready');
  assert.equal(readyAfterSchedule.data.counts.ready, 0);
  assert.equal(readyAfterSchedule.data.counts.scheduled, 1);
  assert.equal(readyAfterSchedule.data.scheduled[0].id, jobId);

  // Stream video final via /api/jobs/:id/video & /api/media/... (Range/206 didukung).
  const videoFull = await fetch(`${baseUrl}/api/jobs/${jobId}/video`);
  assert.equal(videoFull.status, 200);
  assert.match(videoFull.headers.get('content-type'), /video\/mp4/);
  assert.equal(await videoFull.text(), '0123456789abcdefghij');

  const videoRange = await fetch(`${baseUrl}/api/jobs/${jobId}/video`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(videoRange.status, 206);
  assert.equal(videoRange.headers.get('content-range'), 'bytes 0-3/20');
  assert.equal(await videoRange.text(), '0123');

  const mediaPath = 'sesi(25.12.2026)/Job-Tes-Fase-4/raw/source.mp4';
  const mediaStream = await fetch(`${baseUrl}/api/media/${mediaPath.split('/').map(encodeURIComponent).join('/')}`);
  assert.equal(mediaStream.status, 200);
  assert.match(mediaStream.headers.get('content-type'), /video\/mp4/);
  assert.equal(await mediaStream.text(), 'raw-video-bytes');

  const mediaQuery = await fetch(`${baseUrl}/api/media?path=${encodeURIComponent('media/asset/sesi(25.12.2026)/Job-Tes-Fase-4/final/ready_to_upload.mp4')}`);
  assert.equal(mediaQuery.status, 200);
  assert.match(mediaQuery.headers.get('content-type'), /video\/mp4/);
  assert.equal(Buffer.from(await mediaQuery.arrayBuffer()).toString(), '0123456789abcdefghij');

  const traversal = await apiJson('/api/media?path=../package.json');
  assert.equal(traversal.status, 403);
  assert.equal(traversal.data.error.code, 'UNSAFE_PATH');

  // URL publikasi tidak valid -> 400.
  const badUrl = await apiJson(`/api/publish/${jobId}/mark-posted`, { method: 'POST', body: { publishUrl: 'javascript:alert(1)' } });
  assert.equal(badUrl.status, 400);
  assert.equal(badUrl.data.error.code, 'INVALID_PUBLISH_URL');

  // Tandai Posted.
  const posted = await apiJson(`/api/publish/${jobId}/mark-posted`, {
    method: 'POST',
    body: { publishUrl: 'https://www.tiktok.com/@akun/video/1234567890', platformVideoId: '1234567890', platforms: ['tiktok_affiliate'] }
  });
  assert.equal(posted.status, 200);
  assert.equal(posted.data.job.status, 'POSTED');
  assert.equal(posted.data.job.publish_url, 'https://www.tiktok.com/@akun/video/1234567890');
  assert.equal(posted.data.job.publish_attempts, 1);
  assert.ok(posted.data.job.published_at && posted.data.job.posted_at);
  assert.deepEqual(posted.data.job.target_platforms, ['tiktok_affiliate']);

  const queueAfterPost = JSON.parse(fs.readFileSync(stateStore.files.queue, 'utf8'));
  assert.equal(queueAfterPost.jobs.find((job) => job.id === jobId).status, 'POSTED');
  const fallbackAfterPost = JSON.parse(fs.readFileSync(sheets.fallbackFilePath(), 'utf8'));
  const doc = fallbackAfterPost.rows.find((row) => row.job_id === jobId);
  assert.equal(doc.status, 'POSTED');
  assert.equal(doc.platform, 'youtube');
  assert.ok(doc.final_video_path);

  const readyAfterPost = await apiJson('/api/publish/ready');
  assert.equal(readyAfterPost.data.counts.posted, 1);
  assert.equal(readyAfterPost.data.posted[0].status, 'POSTED');

  // Job POSTED tidak bisa dijadwalkan ulang.
  const reschedule = await apiJson(`/api/publish/${jobId}/schedule`, { method: 'POST', body: {} });
  assert.equal(reschedule.status, 409);
  assert.equal(reschedule.data.error.code, 'INVALID_JOB_STATUS');

  // Job tidak ada -> 404.
  const missing = await apiJson('/api/publish/tidak-ada/schedule', { method: 'POST', body: {} });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'JOB_NOT_FOUND');

  // Voiceover belum ada -> 404 untuk endpoint audio.
  const noVoice = await apiJson(`/api/jobs/${jobId}/voiceover`);
  assert.equal(noVoice.status, 404);
});

test('HTTP settings: snapshot sistem (disk C/D, encoder, integrasi, preset) & update ElevenLabs', async () => {
  const snapshot = await apiJson('/api/settings');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.data.ok, true);
  assert.equal(snapshot.data.disks.length, 2);
  assert.deepEqual(snapshot.data.disks.map((disk) => disk.drive), ['C:', 'D:']);
  assert.ok(snapshot.data.disks.every((disk) => typeof disk.ok === 'boolean'));
  const driveD = snapshot.data.disks.find((disk) => disk.drive === 'D:');
  assert.equal(driveD.ok, true);
  assert.ok(driveD.totalBytes > 0);
  assert.ok(driveD.freeBytes > 0);
  assert.ok(driveD.freeBytes <= driveD.totalBytes);

  assert.equal(typeof snapshot.data.integrations.gemini.configured, 'boolean');
  assert.equal(typeof snapshot.data.integrations.elevenlabs.configured, 'boolean');
  assert.equal(typeof snapshot.data.integrations.sheets.configured, 'boolean');
  assert.ok(Array.isArray(snapshot.data.encoder.probes));
  assert.ok(snapshot.data.encoder.probes.some((probe) => probe.encoder === 'h264_nvenc'));
  assert.equal(snapshot.data.schedule.catchUp.minGapMinutes, 15);
  assert.equal(snapshot.data.paths.presetPath, process.env.PRESETS_PATH);
  assert.equal(snapshot.data.elevenlabs.modelId, 'eleven_multilingual_v2');

  const updated = await apiJson('/api/settings/elevenlabs', {
    method: 'PUT',
    body: { voiceId: 'HttpVoice_9', stability: 0.55, similarityBoost: 0.85 }
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.ok, true);
  assert.equal(updated.data.elevenlabs.voiceId, 'HttpVoice_9');
  assert.equal(updated.data.elevenlabs.stability, 0.55);
  assert.equal(updated.data.elevenlabs.similarityBoost, 0.85);

  const savedPreset = JSON.parse(fs.readFileSync(process.env.PRESETS_PATH, 'utf8'));
  assert.equal(savedPreset.elevenlabs.voiceId, 'HttpVoice_9');
  assert.equal(savedPreset.elevenlabs.stability, 0.55);
  assert.equal(savedPreset.elevenlabs.similarityBoost, 0.85);

  const invalid = await apiJson('/api/settings/elevenlabs', { method: 'PUT', body: { stability: 2 } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error.code, 'INVALID_PRESET_VALUE');

  const empty = await apiJson('/api/settings/elevenlabs', { method: 'PUT', body: {} });
  assert.equal(empty.status, 400);
  assert.equal(empty.data.error.code, 'EMPTY_PRESET_UPDATE');
});
