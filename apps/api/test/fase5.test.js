import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '../../..');
const stamp = `${process.pid}-${Date.now()}`;
const sandbox = path.join(projectRoot, 'data', 'temp', `test-fase5-${stamp}`);

// Env harus diatur SEBELUM modul env.js diimpor.
process.env.STATE_DIR = path.join(sandbox, 'state');
process.env.MEDIA_BASE_DIR = path.join(sandbox, 'media', 'asset');
process.env.PRESETS_PATH = path.join(sandbox, 'presets.json');
process.env.SCHEDULE_CONFIG_PATH = path.join(sandbox, 'schedule.json');
process.env.GOOGLE_SHEETS_ID = '';
process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(sandbox, 'tidak-ada.json');
process.env.GEMINI_API_KEY = 'test-gemini-key-fase5';
process.env.ELEVENLABS_API_KEY = '';
process.env.ELEVENLABS_VOICE_ID = '';

fs.mkdirSync(sandbox, { recursive: true });
fs.copyFileSync(path.join(projectRoot, 'config', 'presets.json'), process.env.PRESETS_PATH);
fs.copyFileSync(path.join(projectRoot, 'config', 'schedule.json'), process.env.SCHEDULE_CONFIG_PATH);

const { createApp } = await import('../src/app.js');
const publishRoutes = (await import('../src/routes/publish.js')).default;
const analyticsRoutes = (await import('../src/routes/analytics.js')).default;
const { stateStore } = await import('../src/services/stateStore.js');
const sheets = await import('../src/services/sheets.js');
const {
  analyzeHookText,
  buildWinningHookPromptSection,
  classifyPerformance,
  computeReviewSchedule,
  extractScriptStructure,
  loadWinningHooks,
  winningHooksFilePath
} = await import('../src/services/evaluator.js');
const { buildScriptPrompt, generateScript, RECOMMENDED_GEMINI_MODEL } = await import('../src/services/gemini.js');
const { loadPreset } = await import('../src/services/ffmpeg.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const app = createApp({ extraRouters: [publishRoutes, analyticsRoutes] });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

async function apiJson(pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function geminiResponse(text) {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// Unit: klasifikasi, jadwal H+1/H+3/H+7, ekstraksi hook & struktur
// ---------------------------------------------------------------------------
test('evaluator: klasifikasi WINNER/AVERAGE/FLOP, jadwal H+1/H+3/H+7, dan ekstraksi pola hook', () => {
  const thresholds = { winnerMinViews: 50000, averageMinViews: 5000, winnerMinClicks: 1000, averageMinClicks: 100 };
  assert.equal(classifyPerformance({ views: 120000, clicks: 0 }, thresholds), 'WINNER');
  assert.equal(classifyPerformance({ views: 100, clicks: 1500 }, thresholds), 'WINNER');
  assert.equal(classifyPerformance({ views: 12000, clicks: 20 }, thresholds), 'AVERAGE');
  assert.equal(classifyPerformance({ views: 100, clicks: 300 }, thresholds), 'AVERAGE');
  assert.equal(classifyPerformance({ views: 120, clicks: 1 }, thresholds), 'FLOP');

  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const job = {
    id: 'sched-job',
    status: 'POSTED',
    posted_at: new Date(baseMs).toISOString(),
    evaluation: {
      h1: {
        checked_at: new Date(baseMs + 1.5 * DAY_MS).toISOString(),
        views: 100,
        likes: 1,
        comments: 0,
        clicks: 0,
        status_performa: 'FLOP'
      }
    }
  };
  const schedule = computeReviewSchedule(job, new Date(baseMs + 4 * DAY_MS));
  assert.equal(schedule.entered, true);
  assert.equal(schedule.milestones[0].state, 'done');
  assert.equal(schedule.milestones[0].due_at, new Date(baseMs + 1 * DAY_MS).toISOString());
  assert.equal(schedule.milestones[1].state, 'due');
  assert.equal(schedule.milestones[1].due_at, new Date(baseMs + 3 * DAY_MS).toISOString());
  assert.equal(schedule.milestones[2].state, 'upcoming');
  assert.equal(schedule.milestones[2].due_at, new Date(baseMs + 7 * DAY_MS).toISOString());
  assert.deepEqual(schedule.due_now, ['h3']);
  assert.equal(schedule.latest_evaluation.status_performa, 'FLOP');

  const script = 'Kenapa kamu masih beli kopi mahal tiap hari? Ternyata ada cara hemat 50 ribu sehari. Cukup ganti ke kopi lokal. Klik keranjang kuning sebelum promo habis!';
  const structure = extractScriptStructure(script);
  assert.equal(structure.hook, 'Kenapa kamu masih beli kopi mahal tiap hari?');
  assert.equal(structure.beats[0].role, 'hook');
  assert.equal(structure.beats[1].role, 'isi');
  assert.equal(structure.beats[2].role, 'cta');
  assert.match(structure.structure_summary, /Hook/);
  assert.match(structure.structure_summary, /CTA/);
  const analysis = analyzeHookText(structure.hook);
  assert.ok(analysis.hook_tags.includes('pertanyaan'));
  assert.ok(analysis.hook_tags.includes('sapaan-langsung'));
  assert.match(analysis.hook_pattern, /Pertanyaan/);
});

test('skema & Sheets: tab PerformanceReview tersedia dan baris evaluasi dipetakan lengkap', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(projectRoot, 'scripts', 'backup-sheets-schema.json'), 'utf8'));
  assert.equal(schema.spreadsheet.performanceReviewSheet, 'PerformanceReview');
  const perf = schema.sheets.find((sheet) => sheet.name === 'PerformanceReview');
  assert.ok(perf, 'tab PerformanceReview harus ada di skema');
  const columns = perf.columns.map((column) => column.name);
  for (const required of [
    'h1_views', 'h1_likes', 'h1_comments', 'h1_clicks', 'h1_status_performa',
    'h3_views', 'h3_likes', 'h3_comments', 'h3_clicks', 'h3_status_performa',
    'h7_views', 'h7_likes', 'h7_comments', 'h7_clicks', 'h7_status_performa'
  ]) {
    assert.ok(columns.includes(required), `kolom ${required} harus ada`);
  }
  assert.deepEqual(columns, [...sheets.PERFORMANCE_COLUMNS]);
  const statusColumn = perf.columns.find((column) => column.name === 'h1_status_performa');
  assert.deepEqual(statusColumn.values, ['WINNER', 'AVERAGE', 'FLOP']);

  const checkedAt = new Date().toISOString();
  const row = sheets.buildPerformanceRow({
    id: 'job-row',
    title: 'Judul Row',
    status: 'POSTED',
    published_at: checkedAt,
    target_platforms: ['tiktok_affiliate', 'ig_reels'],
    evaluation: {
      h1: { checked_at: checkedAt, views: 120000, likes: 8000, comments: 300, clicks: 1500, status_performa: 'WINNER', note: 'hook kuat' }
    }
  });
  assert.equal(row.job_id, 'job-row');
  assert.equal(row.target_platforms, 'tiktok_affiliate, ig_reels');
  assert.equal(row.h1_views, 120000);
  assert.equal(row.h1_status_performa, 'WINNER');
  assert.equal(row.h3_views, '');
  assert.equal(row.latest_milestone, 'h1');
  assert.equal(row.latest_status_performa, 'WINNER');
  assert.equal(row.latest_clicks, 1500);
  assert.equal(row.notes, 'hook kuat');
});

// ---------------------------------------------------------------------------
// Integrasi HTTP: /api/analytics -> evaluate -> mark-winning -> Gemini prompt
// ---------------------------------------------------------------------------
const winJobId = 'aaaaaaaa-1111-4222-8333-444444444444';
const postedAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
const winningScript = 'Kenapa kamu masih beli kopi mahal tiap hari? Ternyata ada cara hemat 50 ribu sehari. Cukup ganti ke kopi lokal. Klik keranjang kuning sebelum promo habis!';

test('HTTP analytics: evaluate H+1/H+3, tersimpan di queue.db.json + fallback, mark-winning -> winning_hooks.json -> prompt Gemini', async () => {
  stateStore.upsertJob({
    id: winJobId,
    title: 'Video Kopi Hemat',
    source_platform: 'tiktok',
    status: 'POSTED',
    posted_at: postedAt,
    published_at: postedAt,
    publish_url: 'https://www.tiktok.com/@akun/video/999',
    target_platforms: ['tiktok_affiliate'],
    naskah: winningScript,
    script_text: winningScript,
    caption_src: 'Caption sumber kopi',
    source_url: 'https://www.tiktok.com/@sumber/video/1'
  });

  const overview = await apiJson('/api/analytics');
  assert.equal(overview.status, 200);
  assert.equal(overview.data.ok, true);
  assert.equal(overview.data.source, 'queue.db.json');
  assert.equal(overview.data.config.milestones.length, 3);
  assert.equal(overview.data.config.thresholds.winnerMinViews, 50000);
  const queued = overview.data.queue.find((job) => job.id === winJobId);
  assert.ok(queued, 'job POSTED harus muncul di antrean analytics');
  assert.equal(queued.schedule.entered, true);
  assert.deepEqual(queued.schedule.due_now, ['h1']);
  assert.equal(overview.data.counts.posted, 1);
  assert.equal(overview.data.counts.due, 1);
  assert.equal(overview.data.winningHooks.length, 0);

  // Validasi input.
  const badMilestone = await apiJson(`/api/analytics/${winJobId}/evaluate`, { method: 'POST', body: { milestone: 'h9', views: 10 } });
  assert.equal(badMilestone.status, 400);
  assert.equal(badMilestone.data.error.code, 'INVALID_MILESTONE');

  const badValue = await apiJson(`/api/analytics/${winJobId}/evaluate`, { method: 'POST', body: { milestone: 'h1', views: -5 } });
  assert.equal(badValue.status, 400);
  assert.equal(badValue.data.error.code, 'INVALID_EVALUATION_VALUE');

  const badStatus = await apiJson(`/api/analytics/${winJobId}/evaluate`, { method: 'POST', body: { milestone: 'h1', views: 10, status_performa: 'LUAR_BIASA' } });
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.data.error.code, 'INVALID_PERFORMANCE_STATUS');

  const noMetrics = await apiJson(`/api/analytics/${winJobId}/evaluate`, { method: 'POST', body: { milestone: 'h1' } });
  assert.equal(noMetrics.status, 400);
  assert.equal(noMetrics.data.error.code, 'EVALUATION_METRICS_REQUIRED');

  // Evaluasi H+1 -> otomatis WINNER, tercatat di state + fallback.
  const evaluated = await apiJson(`/api/analytics/${winJobId}/evaluate`, {
    method: 'POST',
    body: { milestone: 'h1', views: 120000, likes: 8000, comments: 350, clicks: 1500, note: 'Hook pertanyaan terbukti kuat' }
  });
  assert.equal(evaluated.status, 200);
  assert.equal(evaluated.data.milestone, 'h1');
  assert.equal(evaluated.data.evaluation.status_performa, 'WINNER');
  assert.equal(evaluated.data.evaluation.status_source, 'auto');
  assert.equal(evaluated.data.schedule.due_now.length, 0);
  assert.equal(evaluated.data.schedule.latest_evaluation.status_performa, 'WINNER');
  assert.equal(evaluated.data.sheet.mode, 'local-fallback');
  assert.ok(evaluated.data.sheet.fallbackPath.endsWith('performance_fallback.json'));

  const queueOnDisk = JSON.parse(fs.readFileSync(stateStore.files.queue, 'utf8'));
  const savedJob = queueOnDisk.jobs.find((job) => job.id === winJobId);
  assert.equal(savedJob.evaluation.h1.views, 120000);
  assert.equal(savedJob.evaluation.h1.clicks, 1500);
  assert.equal(savedJob.evaluation.h1.status_performa, 'WINNER');
  assert.equal(savedJob.h1_views, 120000);
  assert.equal(savedJob.h1_status_performa, 'WINNER');
  assert.equal(savedJob.h7_status_performa, '');

  const fallbackOnDisk = JSON.parse(fs.readFileSync(sheets.performanceFallbackFilePath(), 'utf8'));
  const fallbackRow = fallbackOnDisk.rows.find((row) => row.job_id === winJobId);
  assert.equal(fallbackRow.h1_views, 120000);
  assert.equal(fallbackRow.h1_likes, 8000);
  assert.equal(fallbackRow.h1_comments, 350);
  assert.equal(fallbackRow.h1_clicks, 1500);
  assert.equal(fallbackRow.h1_status_performa, 'WINNER');
  assert.equal(fallbackRow.latest_milestone, 'h1');
  assert.equal(fallbackRow.latest_status_performa, 'WINNER');

  // Evaluasi H+3 -> AVERAGE otomatis.
  const evaluated3 = await apiJson(`/api/analytics/${winJobId}/evaluate`, {
    method: 'POST',
    body: { milestone: 'h3', views: 12000, likes: 400, comments: 20, clicks: 150 }
  });
  assert.equal(evaluated3.status, 200);
  assert.equal(evaluated3.data.evaluation.status_performa, 'AVERAGE');
  assert.equal(evaluated3.data.job.evaluation.h3.views, 12000);
  assert.equal(evaluated3.data.job.evaluation.h1.views, 120000, 'H+1 tidak boleh tertimpa');

  // H+7 belum dievaluasi -> mark-winning untuk H+7 harus ditolak.
  const winNoEval = await apiJson(`/api/analytics/${winJobId}/mark-winning`, { method: 'POST', body: { milestone: 'h7' } });
  assert.equal(winNoEval.status, 400);
  assert.equal(winNoEval.data.error.code, 'EVALUATION_REQUIRED');

  // Tandai winner pada H+1 -> ekstrak pola hook & struktur ke winning_hooks.json.
  const winning = await apiJson(`/api/analytics/${winJobId}/mark-winning`, { method: 'POST', body: { milestone: 'h1' } });
  assert.equal(winning.status, 200);
  assert.equal(winning.data.ok, true);
  assert.equal(winning.data.milestone, 'h1');
  assert.equal(winning.data.winningHooksCount, 1);
  assert.equal(winning.data.hook.job_id, winJobId);
  assert.equal(winning.data.hook.status_performa, 'WINNER');
  assert.equal(winning.data.hook.metrics.views, 120000);
  assert.match(winning.data.hook.hook, /^Kenapa kamu masih beli kopi mahal/);
  assert.match(winning.data.hook.hook_pattern, /Pertanyaan/);
  assert.ok(Array.isArray(winning.data.hook.structure));
  assert.equal(winning.data.hook.structure.length, 3);
  assert.match(winning.data.hook.structure_summary, /CTA/);
  assert.equal(winning.data.job.winning_hook_id, winJobId);

  assert.equal(winningHooksFilePath(), path.join(process.env.STATE_DIR, 'winning_hooks.json'));
  const hooksOnDisk = JSON.parse(fs.readFileSync(winningHooksFilePath(), 'utf8'));
  assert.equal(hooksOnDisk.version, 1);
  assert.equal(hooksOnDisk.hooks.length, 1);
  assert.equal(hooksOnDisk.hooks[0].job_id, winJobId);
  assert.equal(hooksOnDisk.hooks[0].hook_pattern, winning.data.hook.hook_pattern);
  assert.equal(loadWinningHooks().length, 1);

  const listHooks = await apiJson('/api/analytics/winning-hooks');
  assert.equal(listHooks.status, 200);
  assert.equal(listHooks.data.count, 1);
  assert.equal(listHooks.data.winningHooks[0].job_id, winJobId);

  const overviewAfter = await apiJson('/api/analytics');
  assert.equal(overviewAfter.data.counts.winningHooks, 1);
  assert.equal(overviewAfter.data.counts.reviewed, 1);
  assert.equal(overviewAfter.data.counts.winner, 0);
  assert.equal(overviewAfter.data.counts.average, 1);
  assert.equal(overviewAfter.data.queue.find((job) => job.id === winJobId).schedule.latest_evaluation.status_performa, 'AVERAGE');

  // Prompt Gemini otomatis memuat referensi pola hook pemenang.
  const preset = loadPreset();
  const prompt = buildScriptPrompt({
    job: { id: 'job-baru', title: 'Video Baru', caption_src: 'Caption video baru' },
    config: preset.script,
    topic: 'kopi hemat'
  });
  assert.match(prompt, /REFERENSI POLA HOOK PEMENANG/);
  assert.match(prompt, /Video Kopi Hemat/);
  assert.match(prompt, /Pertanyaan/);
  assert.match(prompt, /Kenapa kamu masih beli kopi mahal/);
  assert.match(buildWinningHookPromptSection(), /winning_hooks\.json/);

  // generateScript (fetch dimock) benar-benar mengirim referensi di body request Gemini.
  const originalFetch = globalThis.fetch;
  const requests = [];
  const validReply = JSON.stringify({
    script_text: 'Hook baru yang orisinal. Isi bermanfaat untuk penonton. Klik tautan di bio sekarang.',
    segments: [
      { start: 0, end: 2, text: 'Hook baru yang orisinal' },
      { start: 2, end: 4, text: 'Isi bermanfaat untuk penonton' },
      { start: 4, end: 6, text: 'Klik tautan di bio sekarang' }
    ]
  });
  try {
    globalThis.fetch = async (url, options = {}) => {
      requests.push({ url: String(url), options });
      return geminiResponse(validReply);
    };
    const generated = await generateScript({ job: { id: 'job-baru', title: 'Video Baru', caption_src: 'Caption video baru' } });
    assert.equal(requests.length, 1);
    const requestBody = requests[0].options.body;
    const requestText = typeof requestBody === 'string' ? requestBody : JSON.stringify(requestBody);
    assert.match(requestText, /REFERENSI POLA HOOK PEMENANG/);
    assert.match(requestText, /Video Kopi Hemat/);
    assert.equal(generated.winning_hooks_used, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Hapus referensi -> job tetap ada, tautan winning_hook_id dibersihkan.
  const removed = await apiJson(`/api/analytics/winning-hooks/${winJobId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(removed.data.winningHooksCount, 0);
  const jobAfterRemove = stateStore.getJob(winJobId);
  assert.equal(jobAfterRemove.winning_hook_id, '');
  assert.equal(loadWinningHooks().length, 0);

  const removeMissing = await apiJson('/api/analytics/winning-hooks/tidak-ada', { method: 'DELETE' });
  assert.equal(removeMissing.status, 404);
  assert.equal(removeMissing.data.error.code, 'WINNING_HOOK_NOT_FOUND');
});

test('HTTP analytics: job non-POSTED ditolak & job POSTED baru belum masuk jendela H+1', async () => {
  const editedId = 'bbbbbbbb-1111-4222-8333-444444444444';
  stateStore.upsertJob({
    id: editedId,
    title: 'Belum Tayang',
    status: 'EDITED',
    naskah: 'Naskah belum tayang.',
    created_at: new Date().toISOString()
  });
  const notPostedEval = await apiJson(`/api/analytics/${editedId}/evaluate`, { method: 'POST', body: { views: 100 } });
  assert.equal(notPostedEval.status, 409);
  assert.equal(notPostedEval.data.error.code, 'INVALID_JOB_STATUS');

  const notPostedWin = await apiJson(`/api/analytics/${editedId}/mark-winning`, { method: 'POST', body: {} });
  assert.equal(notPostedWin.status, 409);
  assert.equal(notPostedWin.data.error.code, 'INVALID_JOB_STATUS');

  const freshId = 'cccccccc-1111-4222-8333-444444444444';
  const nowIso = new Date().toISOString();
  stateStore.upsertJob({
    id: freshId,
    title: 'Baru Tayang',
    status: 'POSTED',
    posted_at: nowIso,
    published_at: nowIso,
    naskah: 'Naskah baru tayang.',
    created_at: nowIso
  });

  const overview = await apiJson('/api/analytics');
  assert.equal(overview.status, 200);
  const fresh = overview.data.queue.find((job) => job.id === freshId);
  assert.ok(fresh);
  assert.equal(fresh.schedule.entered, false);
  assert.deepEqual(fresh.schedule.due_now, []);
  assert.equal(fresh.schedule.milestones[0].state, 'upcoming');
  assert.equal(overview.data.counts.posted, 2);
  assert.equal(overview.data.counts.inWindow, 1);

  const missingJob = await apiJson('/api/analytics/tidak-ada/evaluate', { method: 'POST', body: { views: 10 } });
  assert.equal(missingJob.status, 404);
  assert.equal(missingJob.data.error.code, 'JOB_NOT_FOUND');

  // Evaluasi dini H+1 pada job yang baru tayang tetap diperbolehkan (manual).
  const early = await apiJson(`/api/analytics/${freshId}/evaluate`, { method: 'POST', body: { milestone: 'h1', views: 100, likes: 2 } });
  assert.equal(early.status, 200);
  assert.equal(early.data.evaluation.status_performa, 'FLOP');
});

test('gemini: model lama (HTTP 404 retired) otomatis beralih ke gemini-3.5-flash-lite', async () => {
  const preset = structuredClone(loadPreset());
  preset.script.model = 'gemini-2.5-flash';
  const originalFetch = globalThis.fetch;
  const calledModels = [];
  let calls = 0;
  const validReply = JSON.stringify({
    script_text: 'Hook baru yang orisinal. Isi bermanfaat untuk penonton. Klik tautan di bio sekarang.',
    segments: [
      { start: 0, end: 2, text: 'Hook baru yang orisinal' },
      { start: 2, end: 4, text: 'Isi bermanfaat untuk penonton' },
      { start: 4, end: 6, text: 'Klik tautan di bio sekarang' }
    ]
  });

  try {
    globalThis.fetch = async (url, options = {}) => {
      calls += 1;
      const match = String(url).match(/models\/([^:]+):generateContent/);
      calledModels.push(match ? match[1] : String(url));
      if (calls === 1) {
        return new Response(JSON.stringify({
          error: {
            code: 404,
            message: 'This model models/gemini-2.5-flash is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite'
          }
        }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return geminiResponse(validReply);
    };

    const result = await generateScript({ job: { id: 'job-fallback-model', title: 'Tes Fallback' }, preset });
    assert.equal(calls, 2, '1 panggilan model lama + 1 fallback');
    assert.equal(calledModels[0], 'gemini-2.5-flash');
    assert.equal(calledModels[1], RECOMMENDED_GEMINI_MODEL);
    assert.equal(result.model, 'gemini-3.5-flash-lite');
    assert.equal(result.attempts, 1);
    assert.equal(result.segments.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
