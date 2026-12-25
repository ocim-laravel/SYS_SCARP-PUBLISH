import fs from 'node:fs';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { getBinaryStatus } from '../utils/binaries.js';
import { loadPreset, probeEncoder } from './ffmpeg.js';
import * as sheets from './sheets.js';
import { loadScheduleConfig } from './scheduler.js';
import { stateStore } from './stateStore.js';

/**
 * Layanan Settings & System Status (Tab 4):
 * - snapshot status integrasi (Gemini, ElevenLabs, Google Sheets, binary)
 * - status encoder GPU (probe h264_nvenc + fallback)
 * - sisa ruang Drive C & D (fs.statfsSync)
 * - editor preset suara ElevenLabs di config/presets.json
 */

const DRIVES = Object.freeze(['C:', 'D:']);

export function getDiskSpaces(drives = DRIVES) {
  return drives.map((drive) => {
    try {
      const root = process.platform === 'win32'
        ? `${drive}\\`
        : (drive === 'D:' ? '/mnt/d' : '/');
      const stats = fs.statfsSync(root);
      const blockSize = Number(stats.bsize);
      const totalBytes = blockSize * Number(stats.blocks);
      const freeBytes = blockSize * Number(stats.bavail);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        drive,
        ok: true,
        root,
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
        freePercent: totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 1000) / 10 : 0
      };
    } catch (error) {
      return { drive, ok: false, error: error?.message || String(error) };
    }
  });
}

function readPresetSafe() {
  try {
    return loadPreset();
  } catch {
    return null;
  }
}

export async function getEncoderStatus({ refresh = false } = {}) {
  const preset = readPresetSafe();
  const checkedAt = new Date().toISOString();
  const fallback = preset?.encoders?.fallback || 'libx264';

  if (!preset) {
    return {
      preferred: env.preferredEncoder,
      fallback,
      configuredPrimary: env.preferredEncoder,
      probes: [],
      available: [],
      activeEncoder: null,
      nvencAvailable: false,
      checkedAt,
      error: 'config/presets.json tidak dapat dibaca.'
    };
  }

  const order = [...new Set([
    env.preferredEncoder,
    preset.encoders?.preferred,
    fallback,
    'h264_nvenc',
    'libx264'
  ])].filter((encoder) => encoder && typeof preset.encoders?.[encoder] === 'object');

  const probes = [];
  for (const encoder of order) {
    try {
      const result = await probeEncoder({ preset, encoder, force: refresh });
      probes.push({ ...result, checkedAt: new Date().toISOString() });
    } catch (error) {
      probes.push({
        encoder,
        available: false,
        durationMs: 0,
        error: error?.message || String(error),
        code: error?.code || null,
        checkedAt: new Date().toISOString()
      });
    }
  }

  const available = probes.filter((probe) => probe.available).map((probe) => probe.encoder);
  const nvenc = probes.find((probe) => probe.encoder === 'h264_nvenc') || null;

  return {
    preferred: env.preferredEncoder,
    fallback,
    configuredPrimary: preset.encoders?.preferred || env.preferredEncoder,
    probes,
    available,
    activeEncoder: available[0] || null,
    nvencAvailable: Boolean(nvenc?.available),
    checkedAt
  };
}

export function getElevenLabsConfigView(preset) {
  const el = preset?.elevenlabs || {};
  const voiceId = String(el.voiceId || '').trim();
  const envVoiceId = String(env.elevenLabsVoiceId || '').trim();
  return {
    voiceId,
    envVoiceId,
    effectiveVoiceId: voiceId || envVoiceId || '',
    effectiveVoiceSource: voiceId ? 'presets.json' : (envVoiceId ? '.env' : 'auto'),
    modelId: String(el.modelId || env.elevenLabsModelId || 'eleven_multilingual_v2').trim(),
    outputFormat: String(el.outputFormat || 'mp3_44100_128').trim(),
    stability: Number.isFinite(Number(el.stability)) ? Number(el.stability) : 0.5,
    similarityBoost: Number.isFinite(Number(el.similarityBoost)) ? Number(el.similarityBoost) : 0.75,
    style: Number.isFinite(Number(el.style)) ? Number(el.style) : 0.2,
    useSpeakerBoost: el.useSpeakerBoost !== false,
    maxRetries: Number.isFinite(Number(el.maxRetries)) ? Number(el.maxRetries) : 2,
    timeoutMs: Number.isFinite(Number(el.timeoutMs)) ? Number(el.timeoutMs) : 180000
  };
}

function parseRatio(value, label) {
  const number = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw new AppError(`${label} harus berupa angka antara 0 dan 1.`, { code: 'INVALID_PRESET_VALUE', status: 400 });
  }
  return Math.round(number * 1000) / 1000;
}

/**
 * Validasi patch ElevenLabs (camelCase atau snake_case). Hanya field yang dikirim yang diubah.
 */
export function validateElevenLabsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new AppError('Body harus berupa objek JSON berisi field preset ElevenLabs.', { code: 'INVALID_BODY', status: 400 });
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;
  const pick = (...keys) => keys.find((key) => has(key));
  const changes = {};

  const voiceKey = pick('voiceId', 'voice_id');
  if (voiceKey) {
    const raw = patch[voiceKey];
    if (raw !== null && typeof raw !== 'string') {
      throw new AppError('voiceId harus berupa teks.', { code: 'INVALID_VOICE_ID', status: 400 });
    }
    const voiceId = String(raw ?? '').trim();
    if (voiceId.length > 64 || !/^[A-Za-z0-9_-]*$/.test(voiceId)) {
      throw new AppError('voiceId hanya boleh berisi huruf, angka, garis bawah, atau tanda hubung (maks 64 karakter). Kosongkan untuk memakai voice otomatis.', {
        code: 'INVALID_VOICE_ID', status: 400
      });
    }
    changes.voiceId = voiceId;
  }

  const stabilityKey = pick('stability');
  if (stabilityKey) changes.stability = parseRatio(patch[stabilityKey], 'stability');

  const similarityKey = pick('similarityBoost', 'similarity_boost');
  if (similarityKey) changes.similarityBoost = parseRatio(patch[similarityKey], 'similarityBoost');

  const styleKey = pick('style');
  if (styleKey) changes.style = parseRatio(patch[styleKey], 'style');

  const speakerKey = pick('useSpeakerBoost', 'use_speaker_boost');
  if (speakerKey) {
    if (typeof patch[speakerKey] !== 'boolean') {
      throw new AppError('useSpeakerBoost harus bernilai true atau false.', { code: 'INVALID_PRESET_VALUE', status: 400 });
    }
    changes.useSpeakerBoost = patch[speakerKey];
  }

  const modelKey = pick('modelId', 'model_id');
  if (modelKey) {
    const modelId = String(patch[modelKey] ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(modelId)) {
      throw new AppError('modelId ElevenLabs tidak valid (contoh: eleven_multilingual_v2).', { code: 'INVALID_MODEL_ID', status: 400 });
    }
    changes.modelId = modelId;
  }

  if (!Object.keys(changes).length) {
    throw new AppError('Tidak ada perubahan preset yang dikirim (voiceId, stability, similarityBoost, style, useSpeakerBoost, atau modelId).', {
      code: 'EMPTY_PRESET_UPDATE', status: 400
    });
  }
  return changes;
}

/**
 * Update section `elevenlabs` di config/presets.json secara atomik.
 * loadPreset() membaca file di setiap pemanggilan, jadi perubahan langsung berlaku
 * untuk voiceover berikutnya tanpa restart API.
 */
export function updateElevenLabsPreset(patch, { presetPath = env.presetPath } = {}) {
  const changes = validateElevenLabsPatch(patch);

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(presetPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new AppError(`config/presets.json tidak dapat dibaca (${presetPath}): ${error.message}`, {
      code: 'PRESET_INVALID', status: 500
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('Isi config/presets.json bukan objek JSON yang valid.', { code: 'PRESET_INVALID', status: 500 });
  }

  const current = parsed.elevenlabs && typeof parsed.elevenlabs === 'object' && !Array.isArray(parsed.elevenlabs)
    ? parsed.elevenlabs
    : {};
  parsed.elevenlabs = { ...current, ...changes };

  const tmpPath = `${presetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, presetPath);

  return {
    elevenlabs: getElevenLabsConfigView(parsed),
    changed: Object.keys(changes),
    presetPath
  };
}

function summarizePreset(preset) {
  if (!preset) return { valid: false, error: 'config/presets.json tidak dapat dibaca.' };
  return {
    valid: true,
    profile: preset.profile || null,
    width: preset.video?.width || null,
    height: preset.video?.height || null,
    fps: preset.video?.fps || null,
    preferred: preset.encoders?.preferred || null,
    fallback: preset.encoders?.fallback || null,
    scriptModel: preset.script?.model || env.geminiModel
  };
}

function countStatuses(jobs) {
  return jobs.reduce((counts, job) => {
    const status = job.status || 'UNKNOWN';
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, {});
}

/**
 * Snapshot lengkap untuk Tab Settings & System Status.
 */
export async function getSettingsSnapshot({ refreshEncoder = false } = {}) {
  const warnings = [];
  const preset = readPresetSafe();
  if (!preset) warnings.push('config/presets.json tidak dapat dibaca.');

  const binaries = getBinaryStatus();
  const sheetsStatus = sheets.isConfigured();
  const scheduleConfig = loadScheduleConfig();
  warnings.push(...(scheduleConfig.warnings || []));

  const encoder = await getEncoderStatus({ refresh: refreshEncoder });
  if (encoder.error) warnings.push(encoder.error);

  const disks = getDiskSpaces(DRIVES);
  for (const disk of disks) {
    if (!disk.ok) warnings.push(`Gagal membaca ruang Drive ${disk.drive}: ${disk.error}`);
  }

  const jobs = stateStore.listJobs();
  const { warnings: _scheduleWarnings, sourcePath: _sourcePath, ...scheduleView } = scheduleConfig;

  return {
    ok: true,
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    integrations: {
      gemini: { configured: Boolean(env.geminiApiKey), model: env.geminiModel },
      elevenlabs: {
        configured: Boolean(env.elevenLabsApiKey),
        voiceId: env.elevenLabsVoiceId || null,
        modelId: preset?.elevenlabs?.modelId || env.elevenLabsModelId
      },
      sheets: {
        configured: sheetsStatus.configured,
        reason: sheetsStatus.reason || null,
        spreadsheetIdSet: Boolean(env.googleSheetsId),
        credentialsPath: env.googleApplicationCredentials,
        credentialsExist: Boolean(env.googleApplicationCredentials && fs.existsSync(env.googleApplicationCredentials))
      },
      ytdlp: binaries.ytdlp,
      ffmpeg: binaries.ffmpeg,
      ffprobe: binaries.ffprobe
    },
    encoder,
    disks,
    elevenlabs: getElevenLabsConfigView(preset),
    preset: summarizePreset(preset),
    schedule: scheduleView,
    jobs: { total: jobs.length, counts: countStatuses(jobs) },
    paths: {
      projectRoot: env.projectRoot,
      mediaBaseDir: env.mediaBaseDir,
      tempDir: env.tempDir,
      stateDir: env.stateDir,
      presetPath: env.presetPath,
      scheduleConfigPath: env.scheduleConfigPath,
      accountsExamplePath: env.accountsExamplePath,
      accountsExampleExists: fs.existsSync(env.accountsExamplePath)
    },
    warnings: [...new Set(warnings.filter(Boolean))]
  };
}

export const settings = {
  getDiskSpaces,
  getEncoderStatus,
  getElevenLabsConfigView,
  validateElevenLabsPatch,
  updateElevenLabsPreset,
  getSettingsSnapshot
};

export default settings;
