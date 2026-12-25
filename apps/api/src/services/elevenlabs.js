import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureDir } from '../utils/paths.js';
import { loadPreset } from './ffmpeg.js';
import { createProgress } from './progress.js';

/**
 * Modul 2 - Layanan Voiceover ElevenLabs.
 * Seluruh parameter (base URL, model, voice settings, retry) dibaca dari
 * config/presets.json -> section "elevenlabs". voice_id default dari .env
 * (ELEVENLABS_VOICE_ID) bila preset.elevenlabs.voiceId kosong.
 */

const MAX_RETRIES = 2;
let cachedAutoVoiceId = null;
const libraryBlockedVoiceIds = new Set();

// Akun gratis ElevenLabs hanya boleh memakai voice kategori "premade" (bukan library/professional).
const PREFERRED_PREMADE_VOICE_IDS = Object.freeze([
  'EXAVITQu4vr4xnSDxMaL', // Sarah - Mature, Reassuring, Confident (female)
  'TX3LPaxmHKxFdv7VOQHJ', // Liam - Energetic, Social Media Creator (male)
  'cgSgspJ2msm6clMCkdW9', // Jessica - Playful, Bright, Warm (female)
  'JBFqnCBsd6RMkjVDRZzb'  // George - Warm, Captivating Storyteller (male)
]);

export function isLibraryVoiceRestriction(status, data = {}) {
  if (Number(status) !== 402) return false;
  const detail = String(describeError(data, '')).toLowerCase();
  return /library voice|free (users|tier|plan)|upgrade your subscription/.test(detail);
}

export function pickPremadeVoice(voices = [], excludeId = '') {
  const list = Array.isArray(voices) ? voices.filter((voice) => voice?.voice_id) : [];
  const premade = list.filter((voice) => voice.category === 'premade' && String(voice.voice_id) !== String(excludeId || ''));
  for (const preferredId of PREFERRED_PREMADE_VOICE_IDS) {
    const found = premade.find((voice) => voice.voice_id === preferredId);
    if (found) return found;
  }
  if (premade.length) return premade[0];
  return list.find((voice) => voice.category === 'premade') || null;
}

export function getElevenLabsConfig(preset) {
  const cfg = preset?.elevenlabs;
  if (!cfg || typeof cfg !== 'object') {
    throw new AppError('Preset tidak memiliki section "elevenlabs" di config/presets.json.', {
      code: 'PRESET_INVALID',
      status: 500
    });
  }
  const requestedRetries = Number.parseInt(String(cfg.maxRetries ?? 2), 10);
  return {
    apiBaseUrl: String(cfg.apiBaseUrl || 'https://api.elevenlabs.io/v1').replace(/\/+$/, ''),
    voiceId: String(cfg.voiceId || '').trim(),
    modelId: String(cfg.modelId || env.elevenLabsModelId || 'eleven_multilingual_v2').trim(),
    outputFormat: String(cfg.outputFormat || 'mp3_44100_128').trim(),
    stability: Number.isFinite(Number(cfg.stability)) ? Number(cfg.stability) : 0.5,
    similarityBoost: Number.isFinite(Number(cfg.similarityBoost)) ? Number(cfg.similarityBoost) : 0.75,
    style: Number.isFinite(Number(cfg.style)) ? Number(cfg.style) : 0.2,
    useSpeakerBoost: cfg.useSpeakerBoost !== false,
    maxRetries: Math.max(0, Math.min(Number.isFinite(requestedRetries) ? requestedRetries : MAX_RETRIES, MAX_RETRIES)),
    retryDelayMs: Math.max(0, Number(cfg.retryDelayMs) || 0),
    timeoutMs: Math.max(5_000, Number(cfg.timeoutMs) || 180_000)
  };
}

function describeError(data, fallback = 'unknown') {
  const detail = data?.detail;
  if (typeof detail === 'string') return detail;
  if (detail?.message) return detail.message;
  if (data?.message) return data.message;
  return fallback;
}

export function classifyElevenLabsError(status, data = {}) {
  const detail = String(describeError(data, 'unknown')).slice(0, 260);
  const lower = detail.toLowerCase();
  const detailStatus = String(data?.detail?.status || data?.status || '').toLowerCase();

  if (status === 401 || status === 403) {
    return {
      code: 'ELEVENLABS_AUTH_ERROR',
      message: `API key ElevenLabs salah atau tidak memiliki akses (HTTP ${status}): ${detail}`,
      retryable: false
    };
  }
  if (isLibraryVoiceRestriction(status, data)) {
    return {
      code: 'ELEVENLABS_LIBRARY_VOICE_FREE',
      message: `Voice library/professional tidak diizinkan untuk akun gratis ElevenLabs (HTTP ${status}): ${detail}. Gunakan voice kategori premade atau kosongkan ELEVENLABS_VOICE_ID agar otomatis memilih voice gratis.`,
      retryable: false
    };
  }
  if (status === 402 || detailStatus === 'quota_exceeded' || (status === 429 && /quota|credit/.test(lower))) {
    return {
      code: 'ELEVENLABS_QUOTA_EXCEEDED',
      message: `Kuota/kredit ElevenLabs habis (HTTP ${status}): ${detail}`,
      retryable: false
    };
  }
  if (status === 429) {
    return {
      code: 'ELEVENLABS_RATE_LIMITED',
      message: `Rate limit ElevenLabs tercapai (HTTP 429): ${detail}`,
      retryable: true
    };
  }
  if (status >= 500) {
    return {
      code: 'ELEVENLABS_SERVER_ERROR',
      message: `Server ElevenLabs sedang bermasalah (HTTP ${status}): ${detail}`,
      retryable: true
    };
  }
  return {
    code: 'ELEVENLABS_API_ERROR',
    message: `ElevenLabs API error (HTTP ${status}): ${detail}`,
    retryable: false
  };
}

async function fetchVoices(config) {
  let response;
  try {
    response = await fetch(`${config.apiBaseUrl}/voices`, {
      headers: { 'xi-api-key': env.elevenLabsApiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(config.timeoutMs, 30_000))
    });
  } catch (error) {
    throw new AppError(`ElevenLabs tidak dapat dihubungi saat mengambil daftar voice: ${error.message}`, {
      code: 'ELEVENLABS_NETWORK_ERROR',
      status: 502
    });
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const classified = classifyElevenLabsError(response.status, data);
    throw new AppError(classified.message, { code: classified.code, status: 502 });
  }
  return Array.isArray(data?.voices) ? data.voices : [];
}

async function resolveVoiceId(config, jobId) {
  if (config.voiceId) {
    return (libraryBlockedVoiceIds.has(config.voiceId) && cachedAutoVoiceId) ? cachedAutoVoiceId : config.voiceId;
  }
  if (env.elevenLabsVoiceId) {
    return (libraryBlockedVoiceIds.has(env.elevenLabsVoiceId) && cachedAutoVoiceId) ? cachedAutoVoiceId : env.elevenLabsVoiceId;
  }
  if (cachedAutoVoiceId) return cachedAutoVoiceId;

  const voices = await fetchVoices(config);
  const chosen = pickPremadeVoice(voices) || voices[0];
  if (!chosen?.voice_id) {
    throw new AppError('Tidak ada voice ElevenLabs yang bisa dipakai. Isi ELEVENLABS_VOICE_ID di .env atau preset.elevenlabs.voiceId.', {
      code: 'ELEVENLABS_NO_VOICE',
      status: 422
    });
  }

  cachedAutoVoiceId = chosen.voice_id;
  logger.info('elevenlabs', `Voice otomatis dipilih: ${chosen.voice_id} (${chosen.name || 'premade'}).`, {
    eventType: 'produce.log', jobId, stage: 'voiceover', voiceId: chosen.voice_id
  });
  return cachedAutoVoiceId;
}

/**
 * Membuat assets/voiceover.mp3 via ElevenLabs Text-to-Speech API.
 * Retry maksimal 2x untuk error network/rate-limit/5xx; error auth/kuota langsung dilaporkan jelas.
 */
export async function generateVoiceover(options = {}) {
  const text = String(options.text ?? '');
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).length;
  const estimatedMs = Math.min(75_000, Math.max(8_000, words * 420));
  const jobId = options.jobId || null;
  const ownsProgress = !options.progress;
  const progress = options.progress || createProgress({
    jobId,
    step: 'voiceover',
    label: 'Voiceover ElevenLabs',
    estimatedMs,
    stage: 'prepare',
    detail: `Menyiapkan ${words} kata untuk TTS...`
  });
  try {
    const result = await generateVoiceoverCore({ ...options, progress });
    if (ownsProgress) progress.complete(`Voiceover siap · ${(result.bytes / 1024).toFixed(1)} KB · voice ${result.voiceId}`);
    return result;
  } catch (error) {
    if (ownsProgress) progress.fail(error);
    throw error;
  }
}

async function generateVoiceoverCore({ text, outputPath, preset = null, jobId = null, progress = null } = {}) {
  if (!env.elevenLabsApiKey) {
    throw new AppError('ELEVENLABS_API_KEY belum diisi di .env.', {
      code: 'ELEVENLABS_NOT_CONFIGURED',
      status: 400
    });
  }

  const cleanText = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!cleanText) {
    throw new AppError('Teks voiceover kosong.', { code: 'EMPTY_VOICEOVER_TEXT', status: 422 });
  }

  const config = getElevenLabsConfig(preset || loadPreset());
  progress?.stage('voice', 10, { detail: 'Menentukan voice ElevenLabs...' });
  let voiceId = await resolveVoiceId(config, jobId);
  progress?.update(20, { detail: `Voice ${voiceId} dipilih` });
  const buildEndpoint = (id) => `${config.apiBaseUrl}/text-to-speech/${encodeURIComponent(id)}?output_format=${encodeURIComponent(config.outputFormat)}`;
  let endpoint = buildEndpoint(voiceId);
  let switchedToPremade = false;
  const body = JSON.stringify({
    text: cleanText,
    model_id: config.modelId,
    voice_settings: {
      stability: config.stability,
      similarity_boost: config.similarityBoost,
      style: config.style,
      use_speaker_boost: config.useSpeakerBoost
    }
  });

  const totalAttempts = 1 + config.maxRetries;
  let lastError = null;

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const startedAt = Date.now();
    progress?.stage(attempt > 1 ? 'retry' : 'generate', 28, {
      detail: `Memanggil ElevenLabs TTS (${config.modelId}, percobaan ${attempt}/${totalAttempts})...`
    });
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'xi-api-key': env.elevenLabsApiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg'
        },
        body,
        signal: AbortSignal.timeout(config.timeoutMs)
      });
    } catch (error) {
      lastError = new AppError(`ElevenLabs tidak dapat dihubungi: ${error.message}`, {
        code: 'ELEVENLABS_NETWORK_ERROR',
        status: 502
      });
      response = null;
    }

    if (response && !response.ok) {
      const data = await response.json().catch(() => ({}));

      // Guardrail akun gratis: library/professional voice ditolak (402) -> otomatis pindah ke premade voice.
      if (!switchedToPremade && isLibraryVoiceRestriction(response.status, data)) {
        try {
          const voices = await fetchVoices(config);
          const fallbackVoice = pickPremadeVoice(voices, voiceId);
          if (fallbackVoice?.voice_id) {
            const fromVoice = voiceId;
            libraryBlockedVoiceIds.add(fromVoice);
            voiceId = fallbackVoice.voice_id;
            endpoint = buildEndpoint(voiceId);
            switchedToPremade = true;
            cachedAutoVoiceId = voiceId;
            lastError = null;
            logger.warn('elevenlabs', `Voice ${fromVoice} adalah library/professional voice yang tidak diizinkan untuk akun gratis (HTTP 402); beralih otomatis ke premade voice ${voiceId} (${fallbackVoice.name || 'premade'}).`, {
              eventType: 'produce.log', jobId, stage: 'voiceover', from: fromVoice, to: voiceId
            });
            attempt -= 1;
            continue;
          }
        } catch (fallbackError) {
          logger.warn('elevenlabs', `Gagal mengambil daftar voice premade untuk fallback akun gratis: ${fallbackError.message}`, {
            eventType: 'produce.log', jobId, stage: 'voiceover'
          });
        }
      }

      const classified = classifyElevenLabsError(response.status, data);
      lastError = new AppError(classified.message, { code: classified.code, status: 502 });
      if (!classified.retryable) throw lastError;
    }

    if (response && response.ok) {
      progress?.update(76, { stage: 'download', detail: 'Menerima audio voiceover dari ElevenLabs...' });
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) {
        throw new AppError('ElevenLabs mengembalikan audio kosong.', { code: 'ELEVENLABS_EMPTY_AUDIO', status: 502 });
      }
      progress?.update(90, { stage: 'save', detail: `Menyimpan audio (${(buffer.length / 1024).toFixed(1)} KB)...` });
      ensureDir(path.dirname(outputPath));
      const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, outputPath);
      const durationMs = Date.now() - startedAt;
      logger.info('elevenlabs', `Voiceover selesai: ${(buffer.length / 1024).toFixed(1)} KB, voice ${voiceId}, model ${config.modelId} (percobaan ${attempt}).`, {
        eventType: 'produce.log', jobId, stage: 'voiceover', voiceId, modelId: config.modelId, bytes: buffer.length, attempt, durationMs
      });
      return {
        outputPath,
        voiceId,
        modelId: config.modelId,
        voiceSettings: { stability: config.stability, similarity_boost: config.similarityBoost, style: config.style, use_speaker_boost: config.useSpeakerBoost },
        bytes: buffer.length,
        attempts: attempt,
        durationMs
      };
    }

    if (attempt < totalAttempts) {
      const waitMs = config.retryDelayMs * attempt;
      progress?.update(45, { stage: 'retry', detail: `Retry ${attempt}/${config.maxRetries} dalam ${waitMs} ms...` });
      logger.warn('elevenlabs', `Voiceover gagal (${lastError?.message || 'unknown'}); retry ${attempt}/${config.maxRetries} dalam ${waitMs} ms...`, {
        eventType: 'produce.log', jobId, stage: 'voiceover', attempt, maxRetries: config.maxRetries, waitMs, error: lastError?.message
      });
      if (waitMs > 0) await delay(waitMs);
    }
  }

  throw lastError || new AppError('ElevenLabs gagal membuat voiceover.', { code: 'ELEVENLABS_API_ERROR', status: 502 });
}

export const elevenlabs = {
  generateVoiceover,
  getElevenLabsConfig,
  classifyElevenLabsError,
  isLibraryVoiceRestriction,
  pickPremadeVoice
};

export default elevenlabs;
