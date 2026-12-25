import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureDir, getJobPaths, resolveInside } from '../utils/paths.js';
import { stateStore } from './stateStore.js';
import * as sheets from './sheets.js';
import { loadPreset } from './ffmpeg.js';

/**
 * Bagian 5 - Guardrail: Layanan Evaluasi & Review Loop.
 *
 * - Metrik performa video POSTED dijadwalkan pada H+1, H+3, dan H+7 setelah
 *   published_at/posted_at: views, likes, comments, clicks, status_performa
 *   (WINNER / AVERAGE / FLOP).
 * - Data evaluasi disimpan di job `data/state/queue.db.json` (nested `evaluation`
 *   + kolom datar `h1_*`, `h3_*`, `h7_*`) dan disinkronkan ke tab Google Sheets
 *   `PerformanceReview` (fallback lokal `data/state/performance_fallback.json`).
 * - Fitur "Tandai Winning Content": mengekstrak pola hook + struktur naskah dari
 *   video pemenang ke `data/state/winning_hooks.json`.
 * - `gemini.js` membaca `winning_hooks.json` lewat `buildWinningHookPromptSection()`
 *   setiap kali membuat naskah baru di Production Studio.
 */

export const MILESTONES = Object.freeze(['h1', 'h3', 'h7']);
export const REVIEW_OFFSET_DAYS = Object.freeze({ h1: 1, h3: 3, h7: 7 });
export const MILESTONE_LABELS = Object.freeze({ h1: 'H+1', h3: 'H+3', h7: 'H+7' });
export const PERFORMANCE_STATUSES = Object.freeze(['WINNER', 'AVERAGE', 'FLOP']);
export const POSTED_STATUSES = Object.freeze(['POSTED', 'PUBLISHED']);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_METRIC_VALUE = 1_000_000_000_000;
const MAX_WINNING_HOOKS = 100;

const DEFAULT_THRESHOLDS = Object.freeze({
  winnerMinViews: 50_000,
  averageMinViews: 5_000,
  winnerMinClicks: 1_000,
  averageMinClicks: 100
});
const DEFAULT_MAX_HOOKS_IN_PROMPT = 5;

const CTA_PATTERN = /\b(klik|keranjang|checkout|check out|link|tautan|bio|beli|order|pesan|dapatkan|klaim|simpan|follow|share|bagikan|komentar|mumpung|coba sekarang|buruan)\b/i;
const QUESTION_STARTER = /^(apa|apakah|kenapa|mengapa|gimana|bagaimana|siapa|kapan|dimana|di mana|mana|kamu|anda|pernah|tau|tahu)\b/i;
const HOOK_PATTERN_RULES = Object.freeze([
  { tag: 'pertanyaan', label: 'Pertanyaan pemicu rasa ingin tahu', test: (hook) => /\?/.test(hook) || QUESTION_STARTER.test(hook) },
  { tag: 'angka', label: 'Angka / listicle spesifik', test: (hook) => /\b\d+([.,]\d+)?\b|\b(satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|seratus|seribu)\b/i.test(hook) },
  { tag: 'sapaan-langsung', label: 'Sapaan langsung ke penonton', test: (hook) => /\b(kamu|anda|lo|lu|kalian)\b/i.test(hook) },
  { tag: 'urgensi', label: 'Urgensi / batas waktu', test: (hook) => /\b(sekarang|jangan|buruan|sebelum|terlambat|wajib|harus|stop|berhenti|cepat|mumpung)\b/i.test(hook) },
  { tag: 'curiosity-gap', label: 'Curiosity gap', test: (hook) => /\b(ternyata|rahasia|faktanya|padahal|tanpa|jarang|gak banyak|tidak banyak|banyak yang belum)\b/i.test(hook) },
  { tag: 'peringatan', label: 'Peringatan / rasa takut kehilangan', test: (hook) => /\b(jangan|hindari|bahaya|salah|rugi|gagal|awas)\b/i.test(hook) },
  { tag: 'manfaat', label: 'Janji manfaat / solusi', test: (hook) => /\b(hemat|murah|untung|cuan|diskon|gratis|mudah|cepat|hasil|bisa|solusi)\b/i.test(hook) }
]);

// ---------------------------------------------------------------------------
// Konfigurasi & helper umum
// ---------------------------------------------------------------------------
function clampInt(value, fallback, min, max) {
  const number = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function nonNegativeNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function getAnalyticsConfig(preset = null) {
  let resolved = preset;
  if (!resolved) {
    try {
      resolved = loadPreset();
    } catch {
      resolved = null;
    }
  }
  const raw = resolved?.analytics && typeof resolved.analytics === 'object' ? resolved.analytics : {};
  const rawThresholds = raw.thresholds && typeof raw.thresholds === 'object' ? raw.thresholds : {};
  return {
    milestones: [...MILESTONES],
    offsetsDays: { ...REVIEW_OFFSET_DAYS },
    thresholds: {
      winnerMinViews: nonNegativeNumber(rawThresholds.winnerMinViews, DEFAULT_THRESHOLDS.winnerMinViews),
      averageMinViews: nonNegativeNumber(rawThresholds.averageMinViews, DEFAULT_THRESHOLDS.averageMinViews),
      winnerMinClicks: nonNegativeNumber(rawThresholds.winnerMinClicks, DEFAULT_THRESHOLDS.winnerMinClicks),
      averageMinClicks: nonNegativeNumber(rawThresholds.averageMinClicks, DEFAULT_THRESHOLDS.averageMinClicks)
    },
    maxWinningHooksInPrompt: clampInt(raw.maxWinningHooksInPrompt, DEFAULT_MAX_HOOKS_IN_PROMPT, 1, 20)
  };
}

export function isPostedStatus(status) {
  return POSTED_STATUSES.includes(String(status || '').toUpperCase());
}

export function normalizeMilestone(value, { required = false } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (required) {
      throw new AppError('Milestone evaluasi wajib diisi: h1 (H+1), h3 (H+3), atau h7 (H+7).', {
        code: 'INVALID_MILESTONE', status: 400, details: { allowed: [...MILESTONES] }
      });
    }
    return null;
  }
  const raw = String(value).trim().toLowerCase().replace(/\s+/g, '');
  if (['h1', 'h+1', '1', 'd1', 'day1', 'hari1'].includes(raw)) return 'h1';
  if (['h3', 'h+3', '3', 'd3', 'day3', 'hari3'].includes(raw)) return 'h3';
  if (['h7', 'h+7', '7', 'd7', 'day7', 'hari7'].includes(raw)) return 'h7';
  throw new AppError(`Milestone tidak dikenal: ${value}. Gunakan h1, h3, atau h7.`, {
    code: 'INVALID_MILESTONE', status: 400, details: { allowed: [...MILESTONES] }
  });
}

export function normalizePerformanceStatus(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const upper = String(value).trim().toUpperCase();
  if (!PERFORMANCE_STATUSES.includes(upper)) {
    throw new AppError(`status_performa tidak valid: ${value}. Gunakan WINNER, AVERAGE, atau FLOP.`, {
      code: 'INVALID_PERFORMANCE_STATUS', status: 400, details: { allowed: [...PERFORMANCE_STATUSES] }
    });
  }
  return upper;
}

/**
 * Klasifikasi otomatis status_performa dari metrik (bila pengguna tidak memilih manual).
 * Ambang dibaca dari config/presets.json -> analytics.thresholds.
 */
export function classifyPerformance(metrics = {}, thresholds = DEFAULT_THRESHOLDS) {
  const views = nonNegativeNumber(metrics.views, 0);
  const clicks = nonNegativeNumber(metrics.clicks, 0);
  const safe = thresholds || DEFAULT_THRESHOLDS;
  const winnerViews = nonNegativeNumber(safe.winnerMinViews, DEFAULT_THRESHOLDS.winnerMinViews);
  const averageViews = nonNegativeNumber(safe.averageMinViews, DEFAULT_THRESHOLDS.averageMinViews);
  const winnerClicks = nonNegativeNumber(safe.winnerMinClicks, DEFAULT_THRESHOLDS.winnerMinClicks);
  const averageClicks = nonNegativeNumber(safe.averageMinClicks, DEFAULT_THRESHOLDS.averageMinClicks);
  if (views >= winnerViews || clicks >= winnerClicks) return 'WINNER';
  if (views >= averageViews || clicks >= averageClicks) return 'AVERAGE';
  return 'FLOP';
}

function parseMetricInput(value, field) {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).trim();
  if (raw === '') return undefined;
  const normalized = raw.replace(/\s+/g, '');
  const number = Number(normalized);
  if (!Number.isFinite(number) || number < 0 || number > MAX_METRIC_VALUE) {
    throw new AppError(`Nilai ${field} harus berupa angka >= 0.`, {
      code: 'INVALID_EVALUATION_VALUE', status: 400, details: { field }
    });
  }
  return Math.round(number);
}

function normalizeStoredEvaluation(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const evaluation = {};
  for (const key of MILESTONES) {
    const entry = source[key];
    if (entry && typeof entry === 'object') {
      evaluation[key] = {
        checked_at: entry.checked_at || '',
        updated_at: entry.updated_at || entry.checked_at || '',
        views: nonNegativeNumber(entry.views, 0),
        likes: nonNegativeNumber(entry.likes, 0),
        comments: nonNegativeNumber(entry.comments, 0),
        clicks: nonNegativeNumber(entry.clicks, 0),
        status_performa: PERFORMANCE_STATUSES.includes(String(entry.status_performa || '').toUpperCase())
          ? String(entry.status_performa).toUpperCase()
          : '',
        status_source: entry.status_source || '',
        auto_status: entry.auto_status || '',
        note: entry.note ? String(entry.note) : ''
      };
    }
  }
  return evaluation;
}

/** Bentuk kolom datar h1_, h3_, dan h7_ yang ikut disimpan di queue.db.json. */
export function flattenEvaluation(evaluation = {}) {
  const flat = {};
  for (const key of MILESTONES) {
    const entry = evaluation?.[key];
    const checked = Boolean(entry?.checked_at);
    flat[`${key}_checked_at`] = checked ? entry.checked_at : '';
    flat[`${key}_views`] = checked ? nonNegativeNumber(entry.views, 0) : '';
    flat[`${key}_likes`] = checked ? nonNegativeNumber(entry.likes, 0) : '';
    flat[`${key}_comments`] = checked ? nonNegativeNumber(entry.comments, 0) : '';
    flat[`${key}_clicks`] = checked ? nonNegativeNumber(entry.clicks, 0) : '';
    flat[`${key}_status_performa`] = checked ? (entry.status_performa || '') : '';
  }
  return flat;
}

// ---------------------------------------------------------------------------
// Jadwal review H+1 / H+3 / H+7
// ---------------------------------------------------------------------------
export function computeReviewSchedule(job = {}, now = new Date()) {
  const nowMsRaw = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const nowMs = Number.isFinite(nowMsRaw) ? nowMsRaw : Date.now();
  const baseIso = job.posted_at || job.published_at || job.updated_at || job.created_at || '';
  const baseMs = Date.parse(baseIso);
  const hasBase = Number.isFinite(baseMs);
  const evaluation = job.evaluation && typeof job.evaluation === 'object' ? job.evaluation : {};

  const milestones = MILESTONES.map((key) => {
    const offsetDays = REVIEW_OFFSET_DAYS[key];
    const dueMs = hasBase ? baseMs + offsetDays * DAY_MS : null;
    const entry = evaluation[key] && typeof evaluation[key] === 'object' ? evaluation[key] : null;
    const done = Boolean(entry?.checked_at);
    let state = 'upcoming';
    if (done) state = 'done';
    else if (dueMs !== null && nowMs >= dueMs) state = 'due';
    return {
      key,
      label: MILESTONE_LABELS[key],
      offset_days: offsetDays,
      due_at: dueMs !== null ? new Date(dueMs).toISOString() : null,
      state,
      done,
      checked_at: entry?.checked_at || null,
      status_performa: entry?.status_performa || null,
      views: done ? nonNegativeNumber(entry.views, 0) : null,
      likes: done ? nonNegativeNumber(entry.likes, 0) : null,
      comments: done ? nonNegativeNumber(entry.comments, 0) : null,
      clicks: done ? nonNegativeNumber(entry.clicks, 0) : null
    };
  });

  const dueNow = milestones.filter((item) => item.state === 'due').map((item) => item.key);
  const nextDue = milestones.find((item) => item.state === 'upcoming') || null;
  const latest = milestones
    .filter((item) => item.done)
    .sort((a, b) => Date.parse(a.checked_at || 0) - Date.parse(b.checked_at || 0))
    .pop() || null;
  const elapsedDays = hasBase ? Math.max(0, (nowMs - baseMs) / DAY_MS) : 0;
  const h1DueMs = hasBase ? baseMs + REVIEW_OFFSET_DAYS.h1 * DAY_MS : null;
  const entered = hasBase ? (nowMs >= h1DueMs || Boolean(latest)) : Boolean(latest);

  let latestEvaluation = null;
  if (latest) {
    const entry = evaluation[latest.key] || {};
    latestEvaluation = {
      key: latest.key,
      label: latest.label,
      checked_at: entry.checked_at || latest.checked_at,
      views: nonNegativeNumber(entry.views, 0),
      likes: nonNegativeNumber(entry.likes, 0),
      comments: nonNegativeNumber(entry.comments, 0),
      clicks: nonNegativeNumber(entry.clicks, 0),
      status_performa: entry.status_performa || '',
      note: entry.note || ''
    };
  }

  return {
    base_at: hasBase ? new Date(baseMs).toISOString() : null,
    elapsed_days: Math.round(elapsedDays * 100) / 100,
    entered,
    milestones,
    due_now: dueNow,
    next_due: nextDue ? { key: nextDue.key, label: nextDue.label, due_at: nextDue.due_at } : null,
    latest_evaluation: latestEvaluation
  };
}

// ---------------------------------------------------------------------------
// Ekstraksi pola hook & struktur naskah video pemenang
// ---------------------------------------------------------------------------
function normalizeText(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncate(value, maxLength) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function wordCount(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean).length;
}

function splitSentences(text) {
  return normalizeText(text)
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((sentence) => sentence.replace(/^(?:[-*•]\s+|\d{1,2}[.)]\s+)/, '').trim())
    .filter(Boolean);
}

export function resolveJobScriptText(job = {}) {
  const inline = normalizeText(job.naskah || job.script_text || '');
  if (inline) return inline;
  try {
    if (!job.session_folder || !job.job_folder) return '';
    const jobPaths = getJobPaths({ sessionFolder: job.session_folder, jobFolder: job.job_folder });
    const naskahPath = resolveInside(jobPaths.jobDir, 'assets/naskah.txt');
    if (fs.existsSync(naskahPath)) return normalizeText(fs.readFileSync(naskahPath, 'utf8'));
  } catch {
    // Abaikan: job lama mungkin tidak memiliki naskah di disk.
  }
  return '';
}

export function analyzeHookText(hookText) {
  const hook = normalizeText(hookText);
  const tags = HOOK_PATTERN_RULES.filter((rule) => rule.test(hook)).map((rule) => rule.tag);
  let label = 'Pernyataan tegas / benefit-led';
  if (tags.includes('peringatan')) label = 'Peringatan / rasa takut kehilangan';
  else if (tags.includes('pertanyaan') && tags.includes('curiosity-gap')) label = 'Pertanyaan curiosity gap';
  else if (tags.includes('pertanyaan')) label = 'Pertanyaan pemicu rasa ingin tahu';
  else if (tags.includes('angka')) label = 'Angka / listicle spesifik';
  else if (tags.includes('urgensi')) label = 'Urgensi / batas waktu';
  else if (tags.includes('curiosity-gap')) label = 'Curiosity gap';
  else if (tags.includes('sapaan-langsung') && tags.includes('manfaat')) label = 'Sapaan langsung + janji manfaat';
  return { hook_pattern: label, hook_tags: tags };
}

export function extractScriptStructure(text) {
  const normalized = normalizeText(text);
  const sentences = splitSentences(normalized);
  if (!sentences.length) {
    return { hook: '', hook_word_count: 0, beats: [], structure_summary: '' };
  }

  let hook = sentences[0];
  if (wordCount(hook) <= 4 && sentences[1]) {
    const combined = `${hook} ${sentences[1]}`;
    if (wordCount(combined) <= 24) hook = combined;
  }
  hook = truncate(hook, 220);

  const rest = sentences.slice(1);
  let ctaIndex = -1;
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    if (CTA_PATTERN.test(rest[index])) {
      ctaIndex = index;
      break;
    }
  }

  let body = [];
  let cta = '';
  let ctaDetected = false;
  if (rest.length === 1) {
    cta = rest[0];
    ctaDetected = CTA_PATTERN.test(cta);
  } else if (rest.length > 1) {
    if (ctaIndex >= 0) {
      body = rest.slice(0, ctaIndex);
      cta = rest.slice(ctaIndex).join(' ');
      ctaDetected = true;
    } else {
      body = rest.slice(0, -1);
      cta = rest[rest.length - 1];
    }
  }

  const beats = [{ role: 'hook', label: 'Hook (0-3 dtk)', text: hook }];
  if (body.length) {
    beats.push({
      role: 'isi',
      label: 'Isi / Manfaat',
      text: truncate(body.join(' '), 600),
      sentences: body.length
    });
  }
  if (cta) {
    beats.push({
      role: 'cta',
      label: ctaDetected ? 'CTA' : 'Penutup',
      text: truncate(cta, 280),
      sentences: 1
    });
  }

  const summaryParts = [`Hook (${analyzeHookText(hook).hook_pattern.toLowerCase()})`];
  if (body.length) summaryParts.push(`Isi/Manfaat (${body.length} kalimat)`);
  if (cta) summaryParts.push(`${ctaDetected ? 'CTA' : 'Penutup'} (1 kalimat)`);

  return {
    hook,
    hook_word_count: wordCount(hook),
    beats,
    structure_summary: summaryParts.join(' → ')
  };
}

export function extractWinningHook({ job = {}, milestone = 'h1', evaluation = null, config = null } = {}) {
  const analytics = config || getAnalyticsConfig();
  const scriptText = resolveJobScriptText(job);
  const caption = normalizeText(job.caption_src || job.caption || '');
  const title = normalizeText(job.custom_title || job.title || job.original_title || '');
  const basisText = scriptText || caption || title;
  if (!basisText) {
    throw new AppError('Naskah/kaption video pemenang belum tersedia untuk diekstrak pola hook-nya.', {
      code: 'SCRIPT_REQUIRED', status: 422
    });
  }

  const structure = extractScriptStructure(basisText);
  const hookAnalysis = analyzeHookText(structure.hook);
  const metrics = {
    views: nonNegativeNumber(evaluation?.views, 0),
    likes: nonNegativeNumber(evaluation?.likes, 0),
    comments: nonNegativeNumber(evaluation?.comments, 0),
    clicks: nonNegativeNumber(evaluation?.clicks, 0)
  };

  return {
    id: job.id,
    job_id: job.id,
    title: title || '(tanpa judul)',
    platform: job.source_platform || job.platform || '',
    source_url: job.source_url || '',
    publish_url: job.publish_url || '',
    target_platforms: Array.isArray(job.target_platforms) ? job.target_platforms : [],
    milestone,
    status_performa: 'WINNER',
    metrics,
    hook: structure.hook,
    hook_pattern: hookAnalysis.hook_pattern,
    hook_tags: hookAnalysis.hook_tags,
    hook_word_count: structure.hook_word_count,
    structure_summary: structure.structure_summary,
    structure: structure.beats,
    script_source: scriptText ? 'naskah' : (caption ? 'caption_sumber' : 'judul'),
    script_excerpt: truncate(scriptText || basisText, 600),
    thresholds: analytics.thresholds
  };
}

// ---------------------------------------------------------------------------
// Penyimpanan data/state/winning_hooks.json
// ---------------------------------------------------------------------------
export function winningHooksFilePath() {
  return path.join(env.stateDir, 'winning_hooks.json');
}

function emptyHooksStore() {
  return { version: 1, updated_at: null, hooks: [] };
}

export function readWinningHooksStore() {
  const file = winningHooksFilePath();
  if (!fs.existsSync(file)) return emptyHooksStore();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return {
      version: 1,
      updated_at: parsed?.updated_at || null,
      hooks: Array.isArray(parsed?.hooks) ? parsed.hooks.filter(Boolean) : []
    };
  } catch (error) {
    const backup = `${file}.corrupt-${Date.now()}.bak`;
    try {
      fs.copyFileSync(file, backup);
    } catch {
      // abaikan
    }
    logger.warn('analytics', `File ${file} rusak (${error.message}); backup ke ${backup} dan mulai dari koleksi kosong.`, {
      eventType: 'analytics.warning'
    });
    return emptyHooksStore();
  }
}

function writeWinningHooksStore(store) {
  const file = winningHooksFilePath();
  ensureDir(path.dirname(file));
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpFile, file);
}

function sortHooksNewestFirst(hooks) {
  return [...hooks].sort((a, b) => (Date.parse(b.updated_at || b.created_at || 0) || 0) - (Date.parse(a.updated_at || a.created_at || 0) || 0));
}

export function loadWinningHooks() {
  return sortHooksNewestFirst(readWinningHooksStore().hooks);
}

export function formatMetricsShort(metrics = {}) {
  const fmt = (value) => {
    const number = Number(value) || 0;
    try {
      return number.toLocaleString('id-ID');
    } catch {
      return String(number);
    }
  };
  return `${fmt(metrics.views)} views · ${fmt(metrics.likes)} likes · ${fmt(metrics.comments)} komentar · ${fmt(metrics.clicks)} klik`;
}

/** Referensi ringkas pola hook pemenang untuk prompt Gemini. */
export function buildWinningHookReference(hooks = null, { maxHooks } = {}) {
  const list = Array.isArray(hooks) ? hooks : loadWinningHooks();
  const config = getAnalyticsConfig();
  const limit = clampInt(maxHooks, config.maxWinningHooksInPrompt, 1, 20);
  const picked = sortHooksNewestFirst(list).slice(0, limit);
  if (!picked.length) return '';

  return picked.map((hook, index) => {
    const tags = Array.isArray(hook.hook_tags) && hook.hook_tags.length ? ` [${hook.hook_tags.join(', ')}]` : '';
    const milestone = MILESTONE_LABELS[hook.milestone] || hook.milestone || 'H+1';
    const lines = [
      `${index + 1}. "${hook.title || '(tanpa judul)'}" — ${milestone} · ${hook.status_performa || 'WINNER'} · ${formatMetricsShort(hook.metrics)}`,
      `   Pola hook: ${hook.hook_pattern || 'tidak diketahui'}${tags}`,
      `   Contoh hook: "${truncate(hook.hook || '-', 180)}"`,
      `   Struktur naskah: ${hook.structure_summary || 'Hook → Isi → CTA'}`
    ];
    if (Array.isArray(hook.structure) && hook.structure.length) {
      for (const beat of hook.structure) {
        if (!beat?.text) continue;
        lines.push(`     - ${beat.label || beat.role}: ${truncate(beat.text, 150)}`);
      }
    }
    return lines.join('\n');
  }).join('\n');
}

export function buildWinningHookPromptSection(hooks = null) {
  const reference = buildWinningHookReference(hooks);
  if (!reference) return '';
  return [
    'REFERENSI POLA HOOK PEMENANG (dari data/state/winning_hooks.json — pelajari POLA-nya, JANGAN menyalin kalimat/contoh secara verbatim):',
    reference,
    'Instruksi: terapkan pola hook & struktur naskah yang terbukti menang di atas pada naskah baru secara kreatif dan orisinal sesuai topik video sumber saat ini.'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Sinkronisasi & persistensi evaluasi
// ---------------------------------------------------------------------------
async function saveEvaluationState(jobId, evaluation, extraPatch = {}) {
  const nowIso = new Date().toISOString();
  const saved = stateStore.updateJob(jobId, {
    evaluation,
    ...flattenEvaluation(evaluation),
    evaluation_updated_at: nowIso,
    ...extraPatch
  });

  let sheet;
  try {
    sheet = await sheets.syncEvaluation(saved);
  } catch (error) {
    sheet = { synced: false, mode: 'error', error: error.message };
    logger.warn('sheets', `Gagal menyinkronkan evaluasi ${saved.id}: ${error.message}`, {
      eventType: 'sheets.error', scope: 'performance', jobId: saved.id, message: error.message
    });
  }
  return { saved, sheet };
}

/**
 * POST /api/analytics/:jobId/evaluate
 * Body: { milestone?: 'h1'|'h3'|'h7', views?, likes?, comments?, clicks?, status_performa?, note? }
 * Nilai metrik yang tidak dikirim mempertahankan nilai milestone sebelumnya.
 */
export async function updateEvaluation(jobId, payload = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!isPostedStatus(job.status)) {
    throw new AppError(`Job berstatus ${job.status}; evaluasi performa hanya untuk video POSTED/PUBLISHED.`, {
      code: 'INVALID_JOB_STATUS', status: 409
    });
  }

  const evaluation = normalizeStoredEvaluation(job.evaluation);
  const scheduleBefore = computeReviewSchedule(job);
  const explicitMilestone = normalizeMilestone(body.milestone ?? body.milestone_key ?? body.phase);
  const evaluatedKeys = MILESTONES.filter((key) => evaluation[key]?.checked_at);
  const milestone = explicitMilestone || scheduleBefore.due_now[0] || evaluatedKeys[evaluatedKeys.length - 1] || 'h1';
  const previous = evaluation[milestone]?.checked_at ? evaluation[milestone] : {};
  const metrics = {
    views: previous.checked_at ? nonNegativeNumber(previous.views, 0) : 0,
    likes: previous.checked_at ? nonNegativeNumber(previous.likes, 0) : 0,
    comments: previous.checked_at ? nonNegativeNumber(previous.comments, 0) : 0,
    clicks: previous.checked_at ? nonNegativeNumber(previous.clicks, 0) : 0
  };

  let provided = false;
  const nested = body.metrics && typeof body.metrics === 'object' ? body.metrics : {};
  for (const field of ['views', 'likes', 'comments', 'clicks']) {
    const parsed = parseMetricInput(body[field] !== undefined ? body[field] : nested[field], field);
    if (parsed !== undefined) {
      metrics[field] = parsed;
      provided = true;
    }
  }
  if (!provided && !previous.checked_at) {
    throw new AppError('Isi minimal satu metrik performa (views, likes, comments, atau clicks).', {
      code: 'EVALUATION_METRICS_REQUIRED', status: 400
    });
  }

  const manualStatus = normalizePerformanceStatus(body.status_performa ?? body.statusPerforma ?? body.status);
  const config = getAnalyticsConfig();
  const autoStatus = classifyPerformance(metrics, config.thresholds);
  const status = manualStatus || autoStatus;
  const nowIso = new Date().toISOString();
  const noteInput = body.note !== undefined ? body.note : body.notes;
  const note = noteInput === undefined ? String(previous.note || '') : String(noteInput ?? '').trim().slice(0, 500);

  evaluation[milestone] = {
    checked_at: previous.checked_at || nowIso,
    updated_at: nowIso,
    views: metrics.views,
    likes: metrics.likes,
    comments: metrics.comments,
    clicks: metrics.clicks,
    status_performa: status,
    status_source: manualStatus ? 'manual' : 'auto',
    auto_status: autoStatus,
    note
  };

  const { saved, sheet } = await saveEvaluationState(job.id, evaluation);
  const schedule = computeReviewSchedule(saved);

  logger.info('analytics', `Evaluasi ${MILESTONE_LABELS[milestone]} "${saved.title || saved.id}": ${status} (${formatMetricsShort(metrics)}).`, {
    eventType: 'analytics.updated',
    jobId: saved.id,
    title: saved.title || saved.id,
    milestone,
    statusPerforma: status,
    ...metrics
  });

  return {
    ok: true,
    job: saved,
    milestone,
    evaluation: saved.evaluation?.[milestone] || evaluation[milestone],
    schedule,
    sheet
  };
}

/**
 * POST /api/analytics/:jobId/mark-winning
 * Body: { milestone?: 'h1'|'h3'|'h7' }
 * Menandai milestone terpilih sebagai WINNER lalu mengekstrak pola hook + struktur
 * naskah ke data/state/winning_hooks.json agar dipelajari Gemini.
 */
export async function markWinningContent(jobId, payload = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!isPostedStatus(job.status)) {
    throw new AppError(`Job berstatus ${job.status}; winning content hanya bisa ditandai dari video POSTED/PUBLISHED.`, {
      code: 'INVALID_JOB_STATUS', status: 409
    });
  }

  const evaluation = normalizeStoredEvaluation(job.evaluation);
  const scheduleBefore = computeReviewSchedule(job);
  const explicitMilestone = normalizeMilestone(body.milestone ?? body.milestone_key);
  const evaluatedKeys = MILESTONES.filter((key) => evaluation[key]?.checked_at);
  const milestone = explicitMilestone || evaluatedKeys[evaluatedKeys.length - 1] || scheduleBefore.due_now[0] || 'h1';
  const entry = evaluation[milestone];
  if (!entry?.checked_at) {
    throw new AppError(`Isi metrik performa ${MILESTONE_LABELS[milestone]} terlebih dahulu sebelum menjadikan video referensi winning hook.`, {
      code: 'EVALUATION_REQUIRED', status: 400, details: { milestone }
    });
  }

  const config = getAnalyticsConfig();
  const nowIso = new Date().toISOString();
  const metrics = {
    views: nonNegativeNumber(entry.views, 0),
    likes: nonNegativeNumber(entry.likes, 0),
    comments: nonNegativeNumber(entry.comments, 0),
    clicks: nonNegativeNumber(entry.clicks, 0)
  };
  evaluation[milestone] = {
    ...entry,
    status_performa: 'WINNER',
    status_source: 'manual',
    auto_status: entry.auto_status || classifyPerformance(metrics, config.thresholds),
    updated_at: nowIso
  };

  const extracted = extractWinningHook({
    job: { ...job, evaluation },
    milestone,
    evaluation: evaluation[milestone],
    config
  });

  const store = readWinningHooksStore();
  const existingIndex = store.hooks.findIndex((item) => String(item.job_id) === String(job.id));
  const existing = existingIndex >= 0 ? store.hooks[existingIndex] : null;
  const hookRecord = {
    ...extracted,
    created_at: existing?.created_at || nowIso,
    updated_at: nowIso
  };
  if (existingIndex >= 0) store.hooks[existingIndex] = hookRecord;
  else store.hooks.unshift(hookRecord);
  store.hooks = sortHooksNewestFirst(store.hooks).slice(0, MAX_WINNING_HOOKS);
  store.version = 1;
  store.updated_at = nowIso;
  writeWinningHooksStore(store);

  const { saved, sheet } = await saveEvaluationState(job.id, evaluation, {
    winning_hook_id: hookRecord.id,
    winning_marked_at: nowIso,
    winning_milestone: milestone
  });

  logger.info(
    'analytics',
    `Winning content dipelajari dari "${saved.title || saved.id}" (${MILESTONE_LABELS[milestone]}): pola ${hookRecord.hook_pattern}. Total referensi: ${store.hooks.length}.`,
    {
      eventType: 'analytics.winning',
      jobId: saved.id,
      title: saved.title || saved.id,
      milestone,
      statusPerforma: 'WINNER',
      hookId: hookRecord.id,
      hookPattern: hookRecord.hook_pattern,
      winningHooksCount: store.hooks.length
    }
  );

  return {
    ok: true,
    job: saved,
    milestone,
    hook: hookRecord,
    winningHooks: loadWinningHooks(),
    winningHooksCount: store.hooks.length,
    schedule: computeReviewSchedule(saved),
    sheet,
    winningHooksPath: winningHooksFilePath()
  };
}

/** DELETE /api/analytics/winning-hooks/:hookId */
export async function removeWinningHook(hookId) {
  const id = String(hookId ?? '').trim();
  if (!id) {
    throw new AppError('hookId wajib diisi.', { code: 'INVALID_HOOK_ID', status: 400 });
  }
  const store = readWinningHooksStore();
  const index = store.hooks.findIndex((item) => String(item.id) === id || String(item.job_id) === id);
  if (index < 0) {
    throw new AppError(`Winning hook tidak ditemukan: ${id}`, { code: 'WINNING_HOOK_NOT_FOUND', status: 404 });
  }
  const [removed] = store.hooks.splice(index, 1);
  const nowIso = new Date().toISOString();
  store.version = 1;
  store.updated_at = nowIso;
  writeWinningHooksStore(store);

  const linked = stateStore.getJob(removed.job_id);
  if (linked && String(linked.winning_hook_id || '') === String(removed.id)) {
    try {
      const updated = stateStore.updateJob(removed.job_id, {
        winning_hook_id: '',
        winning_marked_at: '',
        winning_milestone: ''
      });
      await sheets.syncEvaluation(updated);
    } catch (error) {
      logger.warn('analytics', `Gagal membersihkan tautan winning hook pada job ${removed.job_id}: ${error.message}`, {
        eventType: 'analytics.warning', jobId: removed.job_id
      });
    }
  }

  logger.info('analytics', `Referensi winning hook dihapus: "${removed.title || removed.job_id}". Sisa referensi: ${store.hooks.length}.`, {
    eventType: 'analytics.winning.removed',
    jobId: removed.job_id,
    hookId: removed.id,
    winningHooksCount: store.hooks.length
  });

  return {
    ok: true,
    removed,
    winningHooks: loadWinningHooks(),
    winningHooksCount: store.hooks.length
  };
}

/**
 * GET /api/analytics
 * Daftar video POSTED beserta jadwal review H+1/H+3/H+7, ringkasan status,
 * koleksi winning hooks, dan konfigurasi ambang performa.
 */
export async function getAnalyticsOverview({ now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();
  const jobs = stateStore.listJobs();
  const posted = jobs.filter((job) => isPostedStatus(job.status));

  const queue = posted.map((job) => ({
    ...job,
    schedule: computeReviewSchedule(job, nowDate)
  }));

  const earliestDue = (item) => {
    const times = item.schedule.milestones
      .filter((milestone) => milestone.state === 'due' && milestone.due_at)
      .map((milestone) => Date.parse(milestone.due_at))
      .filter(Number.isFinite);
    return times.length ? Math.min(...times) : Number.MAX_SAFE_INTEGER;
  };
  const group = (item) => {
    if (item.schedule.due_now.length > 0) return 0;
    if (item.schedule.entered) return 1;
    return 2;
  };
  queue.sort((a, b) => {
    const diff = group(a) - group(b);
    if (diff !== 0) return diff;
    if (group(a) === 0) return earliestDue(a) - earliestDue(b);
    if (group(a) === 1) return (Date.parse(b.evaluation_updated_at || b.updated_at || 0) || 0) - (Date.parse(a.evaluation_updated_at || a.updated_at || 0) || 0);
    return (Date.parse(a.schedule.next_due?.due_at || 0) || Number.MAX_SAFE_INTEGER) - (Date.parse(b.schedule.next_due?.due_at || 0) || Number.MAX_SAFE_INTEGER);
  });

  const winningHooks = loadWinningHooks();
  const config = getAnalyticsConfig();
  const sheetsStatus = sheets.isConfigured();

  const counts = {
    posted: queue.length,
    inWindow: queue.filter((item) => item.schedule.entered).length,
    due: queue.filter((item) => item.schedule.due_now.length > 0).length,
    reviewed: queue.filter((item) => Boolean(item.schedule.latest_evaluation)).length,
    winner: queue.filter((item) => item.schedule.latest_evaluation?.status_performa === 'WINNER').length,
    average: queue.filter((item) => item.schedule.latest_evaluation?.status_performa === 'AVERAGE').length,
    flop: queue.filter((item) => item.schedule.latest_evaluation?.status_performa === 'FLOP').length,
    winningHooks: winningHooks.length
  };

  return {
    ok: true,
    time: new Date(nowMs).toISOString(),
    source: 'queue.db.json',
    sheets: { configured: sheetsStatus.configured, reason: sheetsStatus.reason || null },
    config: {
      milestones: [...MILESTONES],
      offsetsDays: { ...REVIEW_OFFSET_DAYS },
      thresholds: config.thresholds,
      maxWinningHooksInPrompt: config.maxWinningHooksInPrompt,
      winningHooksPath: 'data/state/winning_hooks.json'
    },
    queue,
    winningHooks,
    counts,
    warnings: []
  };
}

export const evaluator = {
  MILESTONES,
  REVIEW_OFFSET_DAYS,
  MILESTONE_LABELS,
  PERFORMANCE_STATUSES,
  getAnalyticsConfig,
  normalizeMilestone,
  normalizePerformanceStatus,
  classifyPerformance,
  flattenEvaluation,
  computeReviewSchedule,
  resolveJobScriptText,
  analyzeHookText,
  extractScriptStructure,
  extractWinningHook,
  winningHooksFilePath,
  readWinningHooksStore,
  loadWinningHooks,
  buildWinningHookReference,
  buildWinningHookPromptSection,
  updateEvaluation,
  markWinningContent,
  removeWinningHook,
  getAnalyticsOverview
};

export default evaluator;
