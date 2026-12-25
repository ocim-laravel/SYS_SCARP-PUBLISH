import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureDir, getJobPaths, resolveInside } from '../utils/paths.js';
import {
  buildFallbackCues,
  normalizeCues,
  splitTextForCaptions,
  writeCaptions
} from '../utils/captions.js';
import { loadPreset } from './ffmpeg.js';
import { buildWinningHookPromptSection, loadWinningHooks } from './evaluator.js';
import { createProgress } from './progress.js';

/**
 * Modul 2 - Layanan penulisan naskah affiliate (Gemini via @google/generative-ai)
 * dan pembuatan subtitle bersih (.ass + .srt) di folder job.
 *
 * Seluruh parameter AI (model, gaya, durasi target, prompts, skema JSON, retry)
 * dibaca dari config/presets.json -> section "script".
 */

const MAX_INVALID_JSON_RETRIES = 2;
// Model pengganti otomatis bila model di preset sudah dihentikan Google (HTTP 404 retired model).
export const RECOMMENDED_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function normalizeModelName(name) {
  return String(name ?? '').trim().replace(/^models\//i, '');
}

function stripJsonFence(text) {
  let value = String(text ?? '').trim();
  if (value.startsWith('```')) {
    value = value.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  }
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start >= 0 && end > start) value = value.slice(start, end + 1);
  return value;
}

export function getScriptConfig(preset = loadPreset()) {
  const config = preset?.script;
  if (!config || typeof config !== 'object') {
    throw new AppError('Preset tidak memiliki section "script" di config/presets.json.', {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  const minDuration = Number(config.targetDurationSeconds?.min);
  const maxDuration = Number(config.targetDurationSeconds?.max);
  if (!Number.isFinite(minDuration) || !Number.isFinite(maxDuration) || maxDuration <= 0) {
    throw new AppError('Preset script.targetDurationSeconds harus berisi min & max yang valid.', {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  if (typeof config.promptTemplate !== 'string' || !config.promptTemplate.trim()) {
    throw new AppError('Preset script.promptTemplate wajib diisi.', { code: 'PRESET_INVALID', status: 500 });
  }
  return config;
}

export function renderPromptTemplate(template, variables = {}) {
  return String(template).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const value = variables[key];
    return value === undefined || value === null ? '' : String(value);
  });
}

export function buildScriptPrompt({ job = {}, config, topic = '', winningHooksBlock } = {}) {
  const minDuration = Number(config.targetDurationSeconds.min);
  const maxDuration = Number(config.targetDurationSeconds.max);
  const wpsMin = Number(config.wordsPerSecond?.min) || 0;
  const wpsMax = Number(config.wordsPerSecond?.max) || 0;
  // Utamakan targetWordCount (mis. 110-160 kata untuk 40-75 detik) bila ada di preset.
  const explicitMinWords = Number(config.targetWordCount?.min);
  const explicitMaxWords = Number(config.targetWordCount?.max);
  const minWords = Number.isFinite(explicitMinWords) && explicitMinWords > 0
    ? Math.round(explicitMinWords)
    : Math.round(minDuration * wpsMin);
  const maxWords = Number.isFinite(explicitMaxWords) && explicitMaxWords > 0
    ? Math.round(explicitMaxWords)
    : Math.round(maxDuration * wpsMax);

  // Bagian 5: referensi pola hook pemenang dari data/state/winning_hooks.json.
  let hooksSection = winningHooksBlock;
  if (hooksSection === undefined) {
    try {
      hooksSection = buildWinningHookPromptSection(loadWinningHooks());
    } catch (error) {
      logger.warn('gemini', `Referensi winning_hooks.json tidak dapat dibaca (${error.message}); naskah dibuat tanpa referensi pemenang.`, {
        eventType: 'produce.log', jobId: job.id, stage: 'script'
      });
      hooksSection = '';
    }
  }

  const variables = {
    title: job.title || job.custom_title || '(tanpa judul)',
    creator: job.creator || '(tidak diketahui)',
    platform: job.source_platform || job.platform || '(tidak diketahui)',
    caption: String(job.caption_src || job.caption || job.notes || '(tidak tersedia)').trim(),
    topic: String(topic || '(tidak ada arahan tambahan; kembangkan dari caption dan judul sumber)').trim(),
    minDuration,
    maxDuration,
    minWords,
    maxWords,
    style: config.style || 'affiliate persuasif',
    winning_hooks: hooksSection || '(belum ada referensi pola hook pemenang; buat hook orisinal yang kuat)'
  };
  const template = String(config.promptTemplate);
  let prompt = renderPromptTemplate(template, variables);
  const hasPlaceholder = /\{\{\s*winning_hooks\s*\}\}/.test(template);
  if (!hasPlaceholder && hooksSection) {
    prompt += `\n\n${hooksSection}`;
  }
  return prompt;
}

export function normalizeSegments(rawSegments) {
  const list = Array.isArray(rawSegments) ? rawSegments : [];
  return list
    .map((segment) => ({
      start: Number(segment?.start),
      end: Number(segment?.end),
      text: String(segment?.text ?? '').replace(/\s+/g, ' ').trim()
    }))
    .filter((segment) => Number.isFinite(segment.start)
      && Number.isFinite(segment.end)
      && segment.start >= 0
      && segment.end > segment.start
      && segment.text)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Menerima format baru { script_text, segments } dan tetap toleran terhadap
 * format lama { naskah, captions } agar kompatibel dengan data/klien lama.
 */
export function parseScriptPayload(text) {
  const raw = stripJsonFence(text);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`JSON tidak valid: ${error.message}`);
  }

  const scriptText = String(parsed?.script_text ?? parsed?.naskah ?? '').replace(/\r\n/g, '\n').trim();
  if (!scriptText) throw new Error('Field "script_text" kosong atau tidak ada.');

  const rawSegments = parsed?.segments ?? parsed?.captions;
  if (!Array.isArray(rawSegments) || !rawSegments.length) {
    throw new Error('Field "segments" kosong atau tidak ada.');
  }
  const segments = normalizeSegments(rawSegments);
  if (!segments.length) throw new Error('Tidak ada segmen caption yang valid (butuh start, end, text).');

  return { script_text: scriptText, segments };
}

/**
 * Meminta Gemini menulis naskah affiliate transformatif + segmen caption.
 * Auto-retry maksimal 2 kali bila JSON/skema respons tidak valid.
 * Progres & ETA dipublikasikan lewat task.progress (step "script").
 */
export async function generateScript(options = {}) {
  const job = options.job || {};
  const ownsProgress = !options.progress;
  const progress = options.progress || createProgress({
    jobId: job.id || null,
    step: 'script',
    label: 'Naskah Gemini + Subtitle',
    estimatedMs: 14000,
    stage: 'prepare',
    detail: 'Menyiapkan prompt naskah...'
  });
  try {
    const result = await generateScriptCore({ ...options, progress });
    if (ownsProgress) progress.complete(`Naskah siap · ${result.segments.length} segmen`);
    return result;
  } catch (error) {
    if (ownsProgress) progress.fail(error);
    throw error;
  }
}

async function generateScriptCore({ job = {}, preset = null, topic = '', progress = null } = {}) {
  if (!env.geminiApiKey) {
    throw new AppError('GEMINI_API_KEY belum diisi di .env.', {
      code: 'GEMINI_NOT_CONFIGURED',
      status: 400
    });
  }

  const resolvedPreset = preset || loadPreset();
  const config = getScriptConfig(resolvedPreset);
  const modelName = normalizeModelName(config.model || env.geminiModel);
  if (!modelName) {
    throw new AppError('Model Gemini belum dikonfigurasi (preset.script.model).', { code: 'PRESET_INVALID', status: 500 });
  }

  const requestedRetries = Number.parseInt(String(config.maxRetriesOnInvalidJson ?? 2), 10);
  const maxRetries = Math.max(0, Math.min(Number.isFinite(requestedRetries) ? requestedRetries : MAX_INVALID_JSON_RETRIES, MAX_INVALID_JSON_RETRIES));
  const retryDelayMs = Math.max(0, Number(config.retryDelayMs) || 0);

  const genAI = new GoogleGenerativeAI(env.geminiApiKey);
  const generationConfig = {
    temperature: Number.isFinite(Number(config.temperature)) ? Number(config.temperature) : 0.85,
    maxOutputTokens: Number.isFinite(Number(config.maxOutputTokens)) ? Number(config.maxOutputTokens) : 2048,
    responseMimeType: 'application/json',
    ...(config.outputFormat?.schema ? { responseSchema: config.outputFormat.schema } : {})
  };
  const modelParams = {
    model: modelName,
    ...(config.systemInstruction ? { systemInstruction: config.systemInstruction } : {}),
    generationConfig
  };
  const requestOptions = config.baseUrl ? { baseUrl: config.baseUrl } : undefined;
  let activeModel = modelName;
  let model = genAI.getGenerativeModel(modelParams, requestOptions);

  let winningHooks = [];
  try {
    winningHooks = loadWinningHooks();
  } catch (error) {
    winningHooks = [];
    logger.warn('gemini', `Gagal membaca data/state/winning_hooks.json (${error.message}); lanjut tanpa referensi pemenang.`, {
      eventType: 'produce.log', jobId: job.id, stage: 'script'
    });
  }
  const winningHooksBlock = buildWinningHookPromptSection(winningHooks);
  const basePrompt = buildScriptPrompt({ job, config, topic, winningHooksBlock });

  logger.info('gemini', `Menulis naskah affiliate dengan ${activeModel} (target ${config.targetDurationSeconds.min}-${config.targetDurationSeconds.max} dtk, gaya ${config.style}).`, {
    eventType: 'produce.log', jobId: job.id, stage: 'script', model: activeModel
  });
  if (winningHooks.length) {
    logger.info('gemini', `Mempelajari ${winningHooks.length} referensi pola hook pemenang dari data/state/winning_hooks.json.`, {
      eventType: 'produce.log', jobId: job.id, stage: 'script', winningHooks: winningHooks.length
    });
  }

  let lastReason = '';
  const totalAttempts = 1 + maxRetries;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    let prompt = basePrompt;
    if (attempt > 1) {
      prompt += `\n\n[PERBAIKAN ${attempt - 1}/${maxRetries}] Respons sebelumnya tidak valid (${lastReason}). Kembalikan HANYA JSON valid sesuai skema, tanpa teks lain.`;
    }
    progress?.stage(attempt > 1 ? 'retry' : 'generate', 18, {
      detail: attempt > 1
        ? `Retry ${attempt - 1}/${maxRetries}: ${lastReason}`.slice(0, 180)
        : `Menulis naskah ${config.targetDurationSeconds.min}-${config.targetDurationSeconds.max} dtk via ${activeModel}...`
    });

    let result;
    try {
      result = await model.generateContent(prompt);
    } catch (error) {
      if (error instanceof AppError) throw error;
      let status = Number(error?.status || 0);
      let detail = String(error?.message || error).slice(0, 300);

      // Guardrail: model yang sudah dihentikan Google (mis. gemini-2.5-flash) dialihkan otomatis.
      const modelRetired = status === 404
        && activeModel !== RECOMMENDED_GEMINI_MODEL
        && /no longer available|not found|not supported|update your code|retired/i.test(detail);
      if (modelRetired) {
        const retiredModel = activeModel;
        activeModel = RECOMMENDED_GEMINI_MODEL;
        model = genAI.getGenerativeModel({ ...modelParams, model: activeModel }, requestOptions);
        logger.warn('gemini', `Model ${retiredModel} tidak tersedia lagi (HTTP 404); beralih otomatis ke ${activeModel}.`, {
          eventType: 'produce.log', jobId: job.id, stage: 'script', from: retiredModel, to: activeModel
        });
        try {
          result = await model.generateContent(prompt);
        } catch (retryError) {
          error = retryError;
          status = Number(error?.status || 0);
          detail = String(error?.message || error).slice(0, 300);
        }
      }

      if (!result) {
        if (status === 429) {
          throw new AppError(`Kuota/rate limit Gemini tercapai (HTTP 429): ${detail}`, {
            code: 'GEMINI_QUOTA_EXCEEDED', status: 502
          });
        }
        throw new AppError(`Gemini API gagal${status ? ` (HTTP ${status})` : ''}: ${detail}`, {
          code: status >= 400 && status < 500 ? 'GEMINI_API_ERROR' : 'GEMINI_NETWORK_ERROR',
          status: 502
        });
      }
    }

    const response = result?.response;
    if (response?.promptFeedback?.blockReason) {
      throw new AppError(`Naskah diblokir kebijakan Gemini (${response.promptFeedback.blockReason}).`, {
        code: 'GEMINI_BLOCKED', status: 422
      });
    }

    let text = '';
    try {
      text = response?.text?.() ?? '';
    } catch (error) {
      lastReason = `respons tidak berisi teks (${String(error?.message || error).slice(0, 140)})`;
      text = '';
    }

    if (text && text.trim()) {
      try {
        const parsed = parseScriptPayload(text);
        const wordCount = parsed.script_text.split(/\s+/).filter(Boolean).length;
        progress?.update(86, { stage: 'parse', detail: `Naskah valid: ${wordCount} kata, ${parsed.segments.length} segmen` });
        logger.info('gemini', `Naskah selesai pada percobaan ${attempt}: ${wordCount} kata, ${parsed.segments.length} segmen.`, {
          eventType: 'produce.log', jobId: job.id, stage: 'script', attempt, segments: parsed.segments.length
        });
        return {
          script_text: parsed.script_text,
          segments: parsed.segments,
          model: activeModel,
          attempts: attempt,
          winning_hooks_used: winningHooks.length
        };
      } catch (error) {
        lastReason = error.message;
      }
    } else if (!lastReason) {
      lastReason = 'respons Gemini kosong';
    }

    if (attempt < totalAttempts) {
      logger.warn('gemini', `Output Gemini tidak valid (${lastReason}); retry ${attempt}/${maxRetries}...`, {
        eventType: 'produce.log', jobId: job.id, stage: 'script', attempt, maxRetries, reason: lastReason
      });
      if (retryDelayMs > 0) await delay(retryDelayMs);
    }
  }

  throw new AppError(`Respons Gemini tidak valid setelah ${totalAttempts} percobaan (retry maksimal ${maxRetries}x): ${lastReason}`, {
    code: 'GEMINI_BAD_RESPONSE',
    status: 502,
    details: { attempts: totalAttempts, maxRetries, reason: lastReason }
  });
}

// ---------------------------------------------------------------------------
// Metadata multi-platform (judul, deskripsi, hashtag, keywords, meta per platform)
// ---------------------------------------------------------------------------
export const PLATFORM_IDS = Object.freeze(['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro']);
export const PLATFORM_LABELS = Object.freeze({
  tiktok_affiliate: 'TikTok Affiliate',
  ig_reels: 'IG Reels',
  youtube_shorts: 'YouTube Shorts',
  fb_pro: 'FB Pro'
});
export const PLATFORM_LIMITS = Object.freeze({
  tiktok_affiliate: { titleMax: 100, descriptionMax: 2200, hashtagsMax: 8, keywordsMax: 8 },
  ig_reels: { titleMax: 125, descriptionMax: 2200, hashtagsMax: 10, keywordsMax: 10 },
  youtube_shorts: { titleMax: 100, descriptionMax: 5000, hashtagsMax: 5, keywordsMax: 15 },
  fb_pro: { titleMax: 100, descriptionMax: 5000, hashtagsMax: 5, keywordsMax: 10 }
});

function clipText(value, maxLength) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!maxLength || text.length <= maxLength) return text;
  return text.slice(0, Math.max(0, maxLength - 1)).trimEnd() + '…';
}

export function normalizeHashtags(value, maxCount = 8) {
  const rawList = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const body = String(item ?? '').trim().replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '');
    if (!body) continue;
    const key = body.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(`#${body}`);
    if (maxCount && result.length >= maxCount) break;
  }
  return result;
}

export function normalizeKeywords(value, maxCount = 10) {
  const rawList = Array.isArray(value) ? value : String(value ?? '').split(/[,;\n]+/);
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    const text = String(item ?? '').trim().replace(/^#+/, '').replace(/\s+/g, ' ');
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (maxCount && result.length >= maxCount) break;
  }
  return result;
}

export function normalizePlatformEntry(platformId, raw = {}) {
  const limits = PLATFORM_LIMITS[platformId] || { titleMax: 120, descriptionMax: 2200, hashtagsMax: 8, keywordsMax: 10 };
  const source = raw && typeof raw === 'object' ? raw : {};
  const metaSource = source.meta && typeof source.meta === 'object' ? source.meta : {};
  return {
    title: clipText(source.title ?? '', limits.titleMax),
    description: clipText(source.description ?? source.caption ?? '', limits.descriptionMax),
    hashtags: normalizeHashtags(source.hashtags ?? source.tags ?? [], limits.hashtagsMax),
    keywords: normalizeKeywords(source.keywords ?? source.tags ?? [], limits.keywordsMax),
    meta: {
      cover_text: clipText(metaSource.cover_text ?? source.cover_text ?? '', 120),
      audience: clipText(metaSource.audience ?? source.audience ?? '', 200),
      posting_tip: clipText(metaSource.posting_tip ?? source.posting_tip ?? '', 240),
      notes: clipText(metaSource.notes ?? source.notes ?? '', 400)
    }
  };
}

export function normalizeMetadataPayload(raw, { strict = false } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const platformsSource = source.platforms && typeof source.platforms === 'object' ? source.platforms : source;
  const platforms = {};
  const platformsList = Array.isArray(platformsSource) ? [] : PLATFORM_IDS;
  for (const platformId of PLATFORM_IDS) {
    const entry = platformsList.includes(platformId) ? platformsSource[platformId] : null;
    if (!entry || typeof entry !== 'object') {
      if (strict) throw new Error(`Metadata platform "${platformId}" tidak ada.`);
      platforms[platformId] = normalizePlatformEntry(platformId, {});
      continue;
    }
    const normalized = normalizePlatformEntry(platformId, entry);
    if (strict) {
      if (!normalized.title) throw new Error(`Metadata "${platformId}" tidak memiliki title.`);
      if (!normalized.description) throw new Error(`Metadata "${platformId}" tidak memiliki description.`);
      if (!normalized.hashtags.length) throw new Error(`Metadata "${platformId}" tidak memiliki hashtags.`);
      if (!Array.isArray(entry.hashtags) && typeof entry.hashtags !== 'string') {
        throw new Error(`Metadata "${platformId}" hashtags harus berupa array.`);
      }
    }
    platforms[platformId] = normalized;
  }
  return { platforms };
}

export function parseMetadataPayload(text) {
  const raw = stripJsonFence(text);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`JSON metadata tidak valid: ${error.message}`);
  }
  const normalized = normalizeMetadataPayload(parsed, { strict: true });
  return { platforms: normalized.platforms };
}

export function metadataToPlainText(platforms = {}, platformId = 'tiktok_affiliate') {
  const entry = platforms?.[platformId] || Object.values(platforms || {})[0] || {};
  return [entry.title, entry.description, (entry.hashtags || []).join(' ')]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
}

export function getMetadataConfig(preset = loadPreset()) {
  const config = preset?.metadata;
  if (!config || typeof config !== 'object') {
    throw new AppError('Preset tidak memiliki section "metadata" di config/presets.json.', {
      code: 'PRESET_INVALID', status: 500
    });
  }
  if (typeof config.promptTemplate !== 'string' || !config.promptTemplate.trim()) {
    throw new AppError('Preset metadata.promptTemplate wajib diisi.', { code: 'PRESET_INVALID', status: 500 });
  }
  return config;
}

export function buildMetadataPrompt({ job = {}, config, topic = '' } = {}) {
  const platformList = (Array.isArray(config.platforms) && config.platforms.length ? config.platforms : PLATFORM_IDS)
    .map((id) => `${PLATFORM_LABELS[id] || id} (${id})`)
    .join(', ');
  const variables = {
    title: job.title || job.custom_title || '(tanpa judul)',
    creator: job.creator || '(tidak diketahui)',
    platform: job.source_platform || job.platform || '(tidak diketahui)',
    caption: String(job.caption_src || job.caption || job.notes || '(tidak tersedia)').trim(),
    topic: String(topic || '(tidak ada arahan tambahan; kembangkan dari caption dan judul sumber)').trim(),
    platforms: platformList
  };
  return renderPromptTemplate(config.promptTemplate, variables);
}

/**
 * Meminta Gemini membuat judul, deskripsi, hashtag, keywords, dan meta untuk
 * setiap platform sosial media (TikTok Affiliate, IG Reels, YouTube Shorts, FB Pro).
 * Auto-retry maksimal 2x bila JSON/skema tidak valid; fallback model retired tetap aktif.
 */
export async function generatePlatformMetadata(options = {}) {
  const job = options.job || {};
  const ownsProgress = !options.progress;
  const progress = options.progress || createProgress({
    jobId: job.id || null,
    step: 'metadata',
    label: 'Metadata AI 4 Platform',
    estimatedMs: 14000,
    stage: 'prepare',
    detail: 'Menyiapkan prompt metadata multi-platform...'
  });
  try {
    const result = await generatePlatformMetadataCore({ ...options, progress });
    if (ownsProgress) progress.complete(`Metadata siap · ${Object.keys(result.platforms).length} platform`);
    return result;
  } catch (error) {
    if (ownsProgress) progress.fail(error);
    throw error;
  }
}

async function generatePlatformMetadataCore({ job = {}, preset = null, topic = '', progress = null } = {}) {
  if (!env.geminiApiKey) {
    throw new AppError('GEMINI_API_KEY belum diisi di .env.', { code: 'GEMINI_NOT_CONFIGURED', status: 400 });
  }
  const resolvedPreset = preset || loadPreset();
  const config = getMetadataConfig(resolvedPreset);
  const modelName = normalizeModelName(config.model || env.geminiModel);
  if (!modelName) {
    throw new AppError('Model Gemini untuk metadata belum dikonfigurasi (preset.metadata.model).', { code: 'PRESET_INVALID', status: 500 });
  }

  const requestedRetries = Number.parseInt(String(config.maxRetriesOnInvalidJson ?? 2), 10);
  const maxRetries = Math.max(0, Math.min(Number.isFinite(requestedRetries) ? requestedRetries : MAX_INVALID_JSON_RETRIES, MAX_INVALID_JSON_RETRIES));
  const retryDelayMs = Math.max(0, Number(config.retryDelayMs) || 0);

  const genAI = new GoogleGenerativeAI(env.geminiApiKey);
  const generationConfig = {
    temperature: Number.isFinite(Number(config.temperature)) ? Number(config.temperature) : 0.8,
    maxOutputTokens: Number.isFinite(Number(config.maxOutputTokens)) ? Number(config.maxOutputTokens) : 3072,
    responseMimeType: 'application/json',
    ...(config.outputFormat?.schema ? { responseSchema: config.outputFormat.schema } : {})
  };
  const modelParams = {
    model: modelName,
    ...(config.systemInstruction ? { systemInstruction: config.systemInstruction } : {}),
    generationConfig
  };
  const requestOptions = config.baseUrl ? { baseUrl: config.baseUrl } : undefined;
  let activeModel = modelName;
  let model = genAI.getGenerativeModel(modelParams, requestOptions);
  const basePrompt = buildMetadataPrompt({ job, config, topic });

  logger.info('gemini', `Menulis metadata multi-platform (4 platform) dengan ${activeModel}.`, {
    eventType: 'produce.log', jobId: job.id, stage: 'metadata', model: activeModel
  });

  let lastReason = '';
  const totalAttempts = 1 + maxRetries;
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    let prompt = basePrompt;
    if (attempt > 1) {
      prompt += `\n\n[PERBAIKAN ${attempt - 1}/${maxRetries}] Respons sebelumnya tidak valid (${lastReason}). Kembalikan HANYA JSON valid sesuai skema, tanpa teks lain.`;
    }
    progress?.stage(attempt > 1 ? 'retry' : 'generate', 18, {
      detail: attempt > 1
        ? `Retry ${attempt - 1}/${maxRetries}: ${lastReason}`.slice(0, 180)
        : `Menulis metadata 4 platform via ${activeModel}...`
    });

    let result;
    try {
      result = await model.generateContent(prompt);
    } catch (error) {
      if (error instanceof AppError) throw error;
      let status = Number(error?.status || 0);
      let detail = String(error?.message || error).slice(0, 300);
      const modelRetired = status === 404
        && activeModel !== RECOMMENDED_GEMINI_MODEL
        && /no longer available|not found|not supported|update your code|retired/i.test(detail);
      if (modelRetired) {
        const retiredModel = activeModel;
        activeModel = RECOMMENDED_GEMINI_MODEL;
        model = genAI.getGenerativeModel({ ...modelParams, model: activeModel }, requestOptions);
        logger.warn('gemini', `Model ${retiredModel} tidak tersedia lagi (HTTP 404); beralih otomatis ke ${activeModel}.`, {
          eventType: 'produce.log', jobId: job.id, stage: 'metadata', from: retiredModel, to: activeModel
        });
        try {
          result = await model.generateContent(prompt);
        } catch (retryError) {
          error = retryError;
          status = Number(error?.status || 0);
          detail = String(error?.message || error).slice(0, 300);
        }
      }
      if (!result) {
        if (status === 429) {
          throw new AppError(`Kuota/rate limit Gemini tercapai (HTTP 429): ${detail}`, {
            code: 'GEMINI_QUOTA_EXCEEDED', status: 502
          });
        }
        throw new AppError(`Gemini API gagal${status ? ` (HTTP ${status})` : ''}: ${detail}`, {
          code: status >= 400 && status < 500 ? 'GEMINI_API_ERROR' : 'GEMINI_NETWORK_ERROR',
          status: 502
        });
      }
    }

    const response = result?.response;
    if (response?.promptFeedback?.blockReason) {
      throw new AppError(`Metadata diblokir kebijakan Gemini (${response.promptFeedback.blockReason}).`, {
        code: 'GEMINI_BLOCKED', status: 422
      });
    }

    let text = '';
    try {
      text = response?.text?.() ?? '';
    } catch (error) {
      lastReason = `respons tidak berisi teks (${String(error?.message || error).slice(0, 140)})`;
      text = '';
    }

    if (text && text.trim()) {
      try {
        const parsed = parseMetadataPayload(text);
        const platformCount = Object.keys(parsed.platforms).length;
        progress?.update(86, { stage: 'parse', detail: `Metadata valid: ${platformCount} platform` });
        logger.info('gemini', `Metadata multi-platform selesai pada percobaan ${attempt}: ${platformCount} platform.`, {
          eventType: 'produce.log', jobId: job.id, stage: 'metadata', attempt, platforms: platformCount
        });
        return {
          platforms: parsed.platforms,
          model: activeModel,
          attempts: attempt,
          generated_at: new Date().toISOString()
        };
      } catch (error) {
        lastReason = error.message;
      }
    } else if (!lastReason) {
      lastReason = 'respons Gemini kosong';
    }

    if (attempt < totalAttempts) {
      logger.warn('gemini', `Output metadata tidak valid (${lastReason}); retry ${attempt}/${maxRetries}...`, {
        eventType: 'produce.log', jobId: job.id, stage: 'metadata', attempt, maxRetries, reason: lastReason
      });
      if (retryDelayMs > 0) await delay(retryDelayMs);
    }
  }

  throw new AppError(`Respons metadata Gemini tidak valid setelah ${totalAttempts} percobaan (retry maksimal ${maxRetries}x): ${lastReason}`, {
    code: 'GEMINI_BAD_RESPONSE', status: 502, details: { attempts: totalAttempts, maxRetries, reason: lastReason }
  });
}

// ---------------------------------------------------------------------------
// Subtitle & artefak naskah di folder job
// ---------------------------------------------------------------------------
export function subtitleStyleFromPreset(preset) {
  const sub = preset?.subtitle || {};
  const styleCfg = { ...(preset?.subtitle_style || {}), ...(sub.subtitle_style || {}) };
  const pickNumber = (...values) => {
    for (const value of values) {
      const num = Number(value);
      if (value !== undefined && value !== null && value !== '' && Number.isFinite(num)) return num;
    }
    return undefined;
  };
  return {
    playResX: Number(preset?.video?.width) || 1080,
    playResY: Number(preset?.video?.height) || 1920,
    fontName: sub.fontName || 'Arial',
    fontSize: Number(sub.fontSize) || 64,
    marginV: pickNumber(sub.marginV, styleCfg.MarginV) ?? 180,
    marginL: Number.isFinite(Number(sub.marginL)) ? Number(sub.marginL) : 80,
    marginR: Number.isFinite(Number(sub.marginR)) ? Number(sub.marginR) : 80,
    bold: sub.bold !== false,
    primaryColor: sub.primaryColor || '&H00FFFFFF',
    outlineColor: sub.outlineColor || '&H00000000',
    backColor: styleCfg.BackColour || sub.backColor || '&H80000000&',
    borderStyle: pickNumber(sub.borderStyle, sub.border_style, styleCfg.BorderStyle) ?? 3,
    outline: Number.isFinite(Number(sub.outline)) ? Number(sub.outline) : 5,
    shadow: Number.isFinite(Number(sub.shadow)) ? Number(sub.shadow) : 1,
    alignment: pickNumber(sub.alignment, styleCfg.Alignment) ?? 2
  };
}

export function scriptArtifactPaths(job, preset) {
  const paths = getJobPaths({ sessionFolder: job.session_folder, jobFolder: job.job_folder });
  const assRel = preset?.subtitle?.assFile || preset?.output?.captionsAssFile || 'assets/captions.ass';
  const srtRel = preset?.subtitle?.srtFile || preset?.output?.captionsSrtFile || 'assets/captions.srt';
  const naskahRel = preset?.output?.naskahFile || 'assets/naskah.txt';
  const scriptRel = preset?.output?.scriptFile || 'assets/script.json';
  return {
    paths,
    assPath: resolveInside(paths.jobDir, assRel),
    srtPath: resolveInside(paths.jobDir, srtRel),
    naskahPath: resolveInside(paths.jobDir, naskahRel),
    scriptJsonPath: resolveInside(paths.jobDir, scriptRel)
  };
}

export function maxSegmentEnd(segments) {
  const ends = (Array.isArray(segments) ? segments : [])
    .map((segment) => Number(segment?.end))
    .filter((value) => Number.isFinite(value) && value > 0);
  return ends.length ? Math.max(...ends) : 0;
}

/**
 * Menghitung cues subtitle dari segmen Gemini/naskah.
 * - durationSeconds diisi (mis. durasi voiceover asli) -> timing diskalakan ke durasi tsb.
 * - kosong -> pakai akhir segmen terakhir, atau target maksimum dari preset.
 */
export function buildCuesForDuration({ scriptText, segments = [], durationSeconds, preset }) {
  const scriptMax = Number(preset?.script?.targetDurationSeconds?.max) || 45;
  const explicit = Number(durationSeconds);
  const target = Number.isFinite(explicit) && explicit > 0
    ? explicit
    : (maxSegmentEnd(segments) || scriptMax);

  // Pecah ulang naskah penuh menjadi potongan pendek (maks. 5-6 kata/layar) yang
  // waktunya diestimasi dari jumlah kata dan menutupi 100% durasi target (00:00 sampai akhir).
  const text = String(scriptText ?? '').trim();
  let cues = text ? buildFallbackCues(text, target) : [];
  if (!cues.length) cues = normalizeCues(segments, target, text);
  if (!cues.length) cues = buildFallbackCues(text, target);
  return cues;
}

/**
 * Membuat ulang segmen & cue dari teks naskah yang diedit manual.
 */
export function buildSegmentsFromText({ text, durationSeconds, preset }) {
  const cleaned = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) {
    throw new AppError('Naskah tidak boleh kosong.', { code: 'EMPTY_SCRIPT', status: 400 });
  }
  const scriptMax = Number(preset?.script?.targetDurationSeconds?.max) || 45;
  const explicit = Number(durationSeconds);
  const target = Number.isFinite(explicit) && explicit > 0 ? explicit : scriptMax;
  const chunks = splitTextForCaptions(cleaned);
  const cues = buildFallbackCues(cleaned, target);
  const segments = cues.map((cue) => ({ start: cue.start, end: cue.end, text: cue.text }));
  return { script_text: cleaned, segments, cues, chunks: chunks.length };
}

/**
 * Menulis artefak naskah & subtitle ke folder job:
 * assets/naskah.txt, assets/script.json, assets/captions.ass, assets/captions.srt
 */
export function writeScriptArtifacts({ job, preset, scriptText, segments = [], cues, meta = {} }) {
  const { paths, assPath, srtPath, naskahPath, scriptJsonPath } = scriptArtifactPaths(job, preset);
  ensureDir(paths.assetsDir);
  const finalCues = Array.isArray(cues) && cues.length
    ? cues
    : buildCuesForDuration({ scriptText, segments, preset });
  if (!finalCues.length) {
    throw new AppError('Tidak ada cue subtitle yang bisa dibuat dari naskah.', { code: 'CAPTIONS_EMPTY', status: 422 });
  }

  const style = subtitleStyleFromPreset(preset);
  writeCaptions({ cues: finalCues, assPath, srtPath, style });
  fs.writeFileSync(naskahPath, `${scriptText}\n`, 'utf8');
  fs.writeFileSync(scriptJsonPath, JSON.stringify({
    script_text: scriptText,
    segments,
    cues: finalCues,
    ...meta,
    updated_at: new Date().toISOString()
  }, null, 2), 'utf8');

  return {
    assPath,
    srtPath,
    naskahPath,
    scriptJsonPath,
    cues: finalCues,
    count: finalCues.length
  };
}

export const gemini = {
  generateScript,
  generatePlatformMetadata,
  buildMetadataPrompt,
  parseMetadataPayload,
  normalizeMetadataPayload,
  normalizePlatformEntry,
  normalizeHashtags,
  normalizeKeywords,
  metadataToPlainText,
  buildScriptPrompt,
  writeScriptArtifacts,
  buildCuesForDuration,
  buildSegmentsFromText,
  parseScriptPayload,
  normalizeSegments,
  scriptArtifactPaths,
  subtitleStyleFromPreset
};

export default gemini;
