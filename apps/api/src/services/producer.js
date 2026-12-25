import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { ensureDir, getJobPaths, resolveInside } from '../utils/paths.js';
import { events } from './events.js';
import { stateStore } from './stateStore.js';
import * as sheets from './sheets.js';
import {
  PLATFORM_IDS,
  buildCuesForDuration,
  buildSegmentsFromText,
  generatePlatformMetadata,
  generateScript,
  maxSegmentEnd,
  metadataToPlainText,
  normalizePlatformEntry,
  normalizeSegments,
  writeScriptArtifacts
} from './gemini.js';
import { generateVoiceover } from './elevenlabs.js';
import { loadPreset, probeDuration, renderVideo } from './ffmpeg.js';
import { createProgress } from './progress.js';

/**
 * Modul 2 - Mesin Produksi modular.
 *
 * Alur status:
 *   DOWNLOADED --(script)--> SCRIPT_READY --(voiceover)--> SCRIPT_READY --(render)--> EDITED
 *
 * Endpoint modular memanggil runScriptStep / updateScriptManual / runVoiceoverStep /
 * runRenderStep / produceJob. Semua langkah menulis queue.db.json lalu sinkron ke
 * Google Sheets (ContentQueue + ScrapeDocumentation) atau fallback lokal.
 */

const activeProductions = new Map();

export function isProducing(jobId) {
  return activeProductions.has(jobId);
}

function publishStep(jobId, step, status, detail = '') {
  events.publish('produce.step', { jobId, step, status, detail });
}

function logStep(jobId, stage, message, extra = {}) {
  logger.info('produce', message, { eventType: 'produce.log', jobId, stage, ...extra });
}

function getJobOrThrow(jobId) {
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  return job;
}

function assertJobStatus(job, allowed, action) {
  if (!allowed.includes(job.status)) {
    throw new AppError(
      `Job berstatus ${job.status}. ${action} hanya untuk status ${allowed.join(' / ')}.`,
      { code: 'INVALID_JOB_STATUS', status: 409 }
    );
  }
}

function toAppError(error, code, prefix) {
  if (error instanceof AppError) return error;
  return new AppError(`${prefix}: ${error?.message || String(error)}`, { code, status: 500 });
}

async function withJobLock(jobId, step, task) {
  if (activeProductions.has(jobId)) {
    throw new AppError('Job ini sedang diproduksi.', { code: 'PRODUCTION_IN_PROGRESS', status: 409 });
  }
  activeProductions.set(jobId, step);
  try {
    return await task();
  } finally {
    activeProductions.delete(jobId);
  }
}

function resolveJobPaths(job) {
  const paths = getJobPaths({ sessionFolder: job.session_folder, jobFolder: job.job_folder });
  ensureDir(paths.assetsDir);
  ensureDir(paths.finalDir);
  return paths;
}

async function syncSheets(job, scope) {
  const warnings = [];

  let queueResult;
  try {
    queueResult = await sheets.syncJob(job);
  } catch (error) {
    queueResult = { synced: false, error: error.message };
    events.publish('sheets.error', { scope, jobId: job.id, message: error.message });
  }
  if (!queueResult.synced) {
    warnings.push(queueResult.reason || queueResult.error || 'Google Sheets belum tersinkron.');
  }

  let documentation;
  try {
    documentation = await sheets.documentScrape(job);
  } catch (error) {
    documentation = { synced: false, error: error.message };
    warnings.push(error.message);
  }
  if (!documentation.synced) {
    warnings.push(documentation.reason || 'Dokumentasi disimpan di fallback lokal.');
  }

  return { sheets: queueResult, documentation, warnings: [...new Set(warnings.filter(Boolean))] };
}

async function markFailed(jobId, stage, error) {
  const message = String(error?.message || error || 'unknown').slice(0, 1000);
  try {
    const current = stateStore.getJob(jobId);
    if (current) {
      const failed = stateStore.updateJob(jobId, { status: 'FAILED', last_error: message });
      await syncSheets(failed, 'production');
    }
  } catch (updateError) {
    console.error(`[producer] Gagal menyimpan status FAILED untuk ${jobId}: ${updateError.message}`);
  }
  events.publish('produce.failed', { jobId, step: stage, message });
  publishStep(jobId, stage, 'failed', message.slice(0, 180));
}

const INVALIDATE_DOWNSTREAM = {
  voiceover_path: '',
  voiceover_duration_seconds: '',
  voiceover_voice_id: '',
  voiceover_model_id: '',
  voiceover_bytes: 0,
  voiceover_generated_at: '',
  final_video_path: '',
  render_encoder: '',
  rendered_at: '',
  render_subtitle_type: '',
  render_subtitle_path: ''
};

function writeMetadataArtifact(job, paths, metadata) {
  ensureDir(paths.assetsDir);
  const metadataPath = path.join(paths.assetsDir, 'metadata.json');
  fs.writeFileSync(metadataPath, JSON.stringify({
    ...metadata,
    job_id: job.id,
    title: job.title || job.custom_title || '',
    updated_at: new Date().toISOString()
  }, null, 2), 'utf8');
  return metadataPath;
}

function normalizeEditOptions(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const rawStart = source.trimStart ?? source.trim_start ?? source.trim_start_seconds ?? 0;
  const rawEnd = source.trimEnd ?? source.trim_end ?? source.trim_end_seconds;
  const trimStart = rawStart === '' || rawStart === null || rawStart === undefined ? 0 : Number(rawStart);
  if (!Number.isFinite(trimStart) || trimStart < 0) {
    throw new AppError('trimStart harus berupa angka detik >= 0.', { code: 'INVALID_EDIT_OPTION', status: 400 });
  }
  let trimEnd = null;
  if (rawEnd !== undefined && rawEnd !== null && rawEnd !== '') {
    trimEnd = Number(rawEnd);
    if (!Number.isFinite(trimEnd) || trimEnd <= 0) {
      throw new AppError('trimEnd harus berupa angka detik > 0.', { code: 'INVALID_EDIT_OPTION', status: 400 });
    }
    if (trimEnd <= trimStart) {
      throw new AppError('trimEnd harus lebih besar dari trimStart.', { code: 'INVALID_EDIT_OPTION', status: 400 });
    }
  }
  return {
    trimStart: Math.max(0, trimStart),
    trimEnd,
    muteAudio: Boolean(source.muteAudio ?? source.mute_audio ?? false)
  };
}

// ---------------------------------------------------------------------------
// Langkah baru (alur Scrape -> Edit Video -> Publish): Metadata AI multi-platform
// ---------------------------------------------------------------------------
async function runMetadataCore(job, { topic = '' } = {}) {
  const preset = loadPreset();
  const paths = resolveJobPaths(job);

  publishStep(job.id, 'metadata', 'started');
  logStep(job.id, 'metadata', 'Menulis judul, deskripsi, hashtag & meta multi-platform via Gemini...');
  const task = createProgress({
    jobId: job.id,
    step: 'metadata',
    label: 'Metadata AI 4 Platform',
    estimatedMs: 16_000,
    stage: 'prepare',
    detail: 'Menyiapkan prompt metadata multi-platform...'
  });

  try {
    const metadata = await generatePlatformMetadata({ job, preset, topic, progress: task });
    task.update(88, { stage: 'save', detail: 'Menyimpan assets/metadata.json...' });
    const now = new Date().toISOString();
    const metadataPath = writeMetadataArtifact(job, paths, metadata);
    const plainText = metadataToPlainText(metadata.platforms, 'tiktok_affiliate');
    const keepEdited = job.status === 'EDITED' && Boolean(job.final_video_path);
    const updated = stateStore.updateJob(job.id, {
      platform_metadata: metadata.platforms,
      metadata_generated_at: now,
      metadata_updated_at: now,
      metadata_model: metadata.model,
      metadata_attempts: metadata.attempts,
      metadata_topic: topic,
      metadata_path: metadataPath,
      metadata_edited: false,
      naskah: plainText,
      script_text: plainText,
      status: keepEdited ? 'EDITED' : 'SCRIPT_READY',
      last_error: ''
    });

    publishStep(job.id, 'metadata', 'completed', `4 platform · ${metadata.model}`);
    logStep(job.id, 'metadata', `Metadata multi-platform tersimpan (${Object.keys(metadata.platforms).length} platform, model ${metadata.model}).`, {
      model: metadata.model, attempts: metadata.attempts
    });

    task.update(93, { stage: 'sheets', detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...' });
    const sync = await syncSheets(updated, 'production');
    task.complete(`Metadata siap · 4 platform · ${metadata.model}`);
    events.publish('produce.metadata.ready', {
      jobId: updated.id,
      title: updated.title,
      model: metadata.model,
      platforms: Object.keys(metadata.platforms).length
    });

    return {
      job: updated,
      metadata: {
        platforms: metadata.platforms,
        model: metadata.model,
        attempts: metadata.attempts,
        generated_at: now,
        path: metadataPath
      },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  } catch (error) {
    task.fail(error);
    await markFailed(job.id, 'metadata', error);
    throw toAppError(error, 'METADATA_FAILED', 'Pembuatan metadata gagal');
  }
}

export async function runMetadataStep(jobId, { topic = '' } = {}) {
  return withJobLock(jobId, 'metadata', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'], 'Membuat metadata');
    return runMetadataCore(job, { topic });
  });
}

/**
 * PATCH /api/produce/:jobId/metadata
 * Simpan editan manual metadata per platform (title, description, hashtags, keywords, meta).
 */
export async function updateMetadataManual(jobId, payload = {}) {
  return withJobLock(jobId, 'metadata-edit', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'], 'Mengedit metadata');

    const body = payload && typeof payload === 'object' ? payload : {};
    const incomingRaw = body.platforms && typeof body.platforms === 'object' ? body.platforms : body;
    const incomingKeys = PLATFORM_IDS.filter((id) => incomingRaw && typeof incomingRaw[id] === 'object');
    if (!incomingKeys.length) {
      throw new AppError('Field "platforms" wajib berisi metadata minimal satu platform.', {
        code: 'METADATA_REQUIRED', status: 400
      });
    }

    const existing = job.platform_metadata && typeof job.platform_metadata === 'object' ? job.platform_metadata : {};
    const merged = {};
    for (const platformId of PLATFORM_IDS) {
      const base = existing[platformId] && typeof existing[platformId] === 'object' ? existing[platformId] : {};
      const patch = incomingRaw[platformId] && typeof incomingRaw[platformId] === 'object' ? incomingRaw[platformId] : {};
      const source = incomingKeys.includes(platformId) ? {
        ...base,
        ...patch,
        meta: { ...(base.meta || {}), ...(patch.meta || {}) }
      } : base;
      merged[platformId] = normalizePlatformEntry(platformId, source);
    }

    const preset = loadPreset();
    const paths = resolveJobPaths(job);
    const now = new Date().toISOString();
    const metadataPayload = {
      platforms: merged,
      model: job.metadata_model || 'manual-edit',
      attempts: Number(job.metadata_attempts || 0),
      generated_at: job.metadata_generated_at || now,
      updated_at: now
    };
    const metadataPath = writeMetadataArtifact(job, paths, metadataPayload);
    const plainText = metadataToPlainText(merged, 'tiktok_affiliate');
    const keepStatus = ['EDITED', 'SCHEDULED'].includes(job.status) ? job.status : 'SCRIPT_READY';
    const updated = stateStore.updateJob(job.id, {
      platform_metadata: merged,
      metadata_updated_at: now,
      metadata_path: metadataPath,
      metadata_edited: true,
      naskah: plainText,
      script_text: plainText,
      status: keepStatus,
      last_error: ''
    });

    logStep(job.id, 'metadata', 'Metadata multi-platform diedit manual & disimpan.');
    const task = createProgress({
      jobId: job.id,
      step: 'metadata',
      label: 'Simpan Metadata Manual',
      estimatedMs: 5000,
      stage: 'sheets',
      detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...'
    });
    const sync = await syncSheets(updated, 'production');
    task.complete(`Metadata manual tersimpan · ${incomingKeys.length} platform`);
    events.publish('produce.metadata.saved', {
      jobId: updated.id,
      title: updated.title,
      platforms: incomingKeys.length,
      manual: true
    });

    return {
      ok: true,
      job: updated,
      metadata: { platforms: merged, model: 'manual-edit', updated_at: now, path: metadataPath },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  });
}

// ---------------------------------------------------------------------------
// Langkah 1 (legacy): Naskah Gemini + subtitle
// ---------------------------------------------------------------------------
async function runScriptCore(job, { topic = '' } = {}) {
  const preset = loadPreset();
  resolveJobPaths(job);

  publishStep(job.id, 'script', 'started');
  logStep(job.id, 'script', 'Menulis naskah affiliate via Gemini...');
  const task = createProgress({
    jobId: job.id,
    step: 'script',
    label: 'Naskah Gemini + Subtitle',
    estimatedMs: 16_000,
    stage: 'prepare',
    detail: 'Menyiapkan prompt naskah affiliate...'
  });

  try {
    const script = await generateScript({ job, preset, topic, progress: task });
    task.stage('captions', 88, { detail: 'Memecah naskah menjadi caption pendek 5-6 kata & menulis .ass/.srt...' });
    const cues = buildCuesForDuration({ scriptText: script.script_text, segments: script.segments, preset });
    const artifacts = writeScriptArtifacts({
      job,
      preset,
      scriptText: script.script_text,
      segments: script.segments,
      cues,
      meta: { kind: 'gemini', model: script.model, attempts: script.attempts }
    });

    const now = new Date().toISOString();
    const wordCount = script.script_text.split(/\s+/).filter(Boolean).length;
    const updated = stateStore.updateJob(job.id, {
      naskah: script.script_text,
      script_text: script.script_text,
      script_segments: script.segments,
      captions_ass_path: artifacts.assPath,
      captions_srt_path: artifacts.srtPath,
      naskah_path: artifacts.naskahPath,
      script_json_path: artifacts.scriptJsonPath,
      captions_cues: cues.length,
      script_model: script.model,
      script_attempts: script.attempts,
      script_generated_at: now,
      script_edited: false,
      status: 'SCRIPT_READY',
      last_error: '',
      ...INVALIDATE_DOWNSTREAM
    });

    publishStep(job.id, 'script', 'completed', `${wordCount} kata · ${cues.length} segmen`);
    logStep(job.id, 'script', `Naskah & subtitle tersimpan (${cues.length} segmen). Status SCRIPT_READY.`, {
      model: script.model, attempts: script.attempts
    });

    task.update(93, { stage: 'sheets', detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...' });
    const sync = await syncSheets(updated, 'production');
    task.complete(`Naskah siap · ${wordCount} kata · ${cues.length} segmen caption`);
    events.publish('produce.script.ready', { jobId: updated.id, title: updated.title, segments: cues.length });
    return {
      job: updated,
      script: {
        script_text: script.script_text,
        segments: script.segments,
        model: script.model,
        attempts: script.attempts
      },
      captions: {
        count: cues.length,
        assPath: artifacts.assPath,
        srtPath: artifacts.srtPath,
        naskahPath: artifacts.naskahPath,
        scriptJsonPath: artifacts.scriptJsonPath
      },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  } catch (error) {
    task.fail(error);
    await markFailed(job.id, 'script', error);
    throw toAppError(error, 'SCRIPT_FAILED', 'Produksi naskah gagal');
  }
}

export async function runScriptStep(jobId, { topic = '' } = {}) {
  return withJobLock(jobId, 'script', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'FAILED', 'EDITED'], 'Menulis naskah');
    const rawAbs = job.local_path ? path.resolve(job.local_path) : '';
    if (!rawAbs || !fs.existsSync(rawAbs)) {
      throw new AppError('File video mentah tidak ditemukan. Jalankan scrape ulang.', {
        code: 'RAW_NOT_FOUND', status: 422
      });
    }
    return runScriptCore(job, { topic });
  });
}

/**
 * PATCH script: simpan editan naskah manual lalu regenerate captions.ass/.srt.
 */
export async function updateScriptManual(jobId, payload = {}) {
  return withJobLock(jobId, 'script-edit', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'FAILED', 'EDITED'], 'Mengedit naskah');

    const body = payload && typeof payload === 'object' ? payload : {};
    const scriptText = String(body.script_text ?? body.naskah ?? body.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!scriptText) {
      throw new AppError('Field "script_text" (atau "naskah") wajib diisi dan tidak boleh kosong.', {
        code: 'EMPTY_SCRIPT', status: 400
      });
    }
    const rawAbs = job.local_path ? path.resolve(job.local_path) : '';
    if (!rawAbs || !fs.existsSync(rawAbs)) {
      throw new AppError('File video mentah tidak ditemukan. Jalankan scrape ulang.', {
        code: 'RAW_NOT_FOUND', status: 422
      });
    }

    const explicitDuration = Number(body.durationSeconds);
    const voiceDuration = explicitDuration > 0
      ? explicitDuration
      : (Number(job.voiceover_duration_seconds) > 0 ? Number(job.voiceover_duration_seconds) : undefined);

    const preset = loadPreset();
    resolveJobPaths(job);

    let segments;
    let cues;
    if (Array.isArray(body.segments) && body.segments.length) {
      segments = normalizeSegments(body.segments);
      if (!segments.length) {
        throw new AppError('Field "segments" tidak berisi segmen valid (butuh start, end, text).', {
          code: 'INVALID_SEGMENTS', status: 400
        });
      }
      cues = buildCuesForDuration({ scriptText, segments, durationSeconds: voiceDuration, preset });
    } else {
      const built = buildSegmentsFromText({ text: scriptText, durationSeconds: voiceDuration, preset });
      segments = built.segments;
      cues = built.cues;
    }

    publishStep(job.id, 'script', 'started', 'edit manual');
    try {
      const artifacts = writeScriptArtifacts({
        job,
        preset,
        scriptText,
        segments,
        cues,
        meta: { kind: 'manual-edit', model: job.script_model || null }
      });
      const wordCount = scriptText.split(/\s+/).filter(Boolean).length;
      const updated = stateStore.updateJob(job.id, {
        naskah: scriptText,
        script_text: scriptText,
        script_segments: segments,
        captions_ass_path: artifacts.assPath,
        captions_srt_path: artifacts.srtPath,
        naskah_path: artifacts.naskahPath,
        script_json_path: artifacts.scriptJsonPath,
        captions_cues: cues.length,
        script_generated_at: new Date().toISOString(),
        script_edited: true,
        status: 'SCRIPT_READY',
        last_error: '',
        ...INVALIDATE_DOWNSTREAM
      });
      publishStep(job.id, 'script', 'completed', `edit manual · ${wordCount} kata · ${cues.length} segmen`);
      logStep(job.id, 'script', `Naskah manual disimpan & subtitle digenerate ulang (${cues.length} segmen). Status SCRIPT_READY.`);

      const task = createProgress({
        jobId: job.id,
        step: 'script',
        label: 'Simpan Naskah Manual + Subtitle',
        estimatedMs: 4000,
        stage: 'sheets',
        detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...'
      });
      const sync = await syncSheets(updated, 'production');
      task.complete(`Naskah manual tersimpan · ${cues.length} segmen subtitle`);
      events.publish('produce.script.ready', { jobId: updated.id, title: updated.title, segments: cues.length, manual: true });
      return {
        job: updated,
        script: {
          script_text: scriptText,
          segments,
          model: job.script_model || 'manual',
          attempts: 0,
          edited: true
        },
        captions: {
          count: cues.length,
          assPath: artifacts.assPath,
          srtPath: artifacts.srtPath,
          naskahPath: artifacts.naskahPath,
          scriptJsonPath: artifacts.scriptJsonPath
        },
        sheets: sync.sheets,
        documentation: sync.documentation,
        warnings: sync.warnings
      };
    } catch (error) {
      await markFailed(job.id, 'script', error);
      throw toAppError(error, 'SCRIPT_EDIT_FAILED', 'Gagal menyimpan editan naskah');
    }
  });
}

// ---------------------------------------------------------------------------
// Langkah 2: Voiceover ElevenLabs + sinkronisasi ulang subtitle ke durasi asli
// ---------------------------------------------------------------------------
async function runVoiceoverCore(job) {
  const text = String(job.naskah || job.script_text || '').trim();
  if (!text) {
    throw new AppError('Naskah belum tersedia. Jalankan langkah script terlebih dahulu.', {
      code: 'SCRIPT_REQUIRED', status: 409
    });
  }

  const preset = loadPreset();
  const paths = resolveJobPaths(job);
  const voiceRel = preset.output?.voiceoverFile || 'assets/voiceover.mp3';
  const voiceAbs = resolveInside(paths.jobDir, voiceRel);

  publishStep(job.id, 'voiceover', 'started');
  logStep(job.id, 'voiceover', 'Membuat voiceover via ElevenLabs...');
  const words = text.split(/\s+/).filter(Boolean).length;
  const estimatedMs = Math.min(80_000, Math.max(10_000, words * 420 + 6_000));
  const task = createProgress({
    jobId: job.id,
    step: 'voiceover',
    label: 'Voiceover ElevenLabs + Sinkron Subtitle',
    estimatedMs,
    stage: 'prepare',
    detail: `Menyiapkan ${words} kata untuk voiceover...`
  });

  try {
    const voice = await generateVoiceover({ text, outputPath: voiceAbs, preset, jobId: job.id, progress: task });
    task.stage('captions', 80, { detail: 'Menyinkronkan ulang subtitle ke durasi voiceover asli...' });
    const durationSeconds = await probeDuration(voiceAbs);
    const roundedDuration = Math.round(durationSeconds * 100) / 100;

    publishStep(job.id, 'captions', 'started');
    task.update(84, { detail: `Menyusun caption 5-6 kata untuk ${durationSeconds.toFixed(2)} dtk...` });
    const segments = Array.isArray(job.script_segments) ? job.script_segments : [];
    const cues = buildCuesForDuration({ scriptText: text, segments, durationSeconds, preset });
    task.update(89, { stage: 'save', detail: `Menulis ${cues.length} cue ke assets/captions.ass & .srt...` });
    const artifacts = writeScriptArtifacts({
      job,
      preset,
      scriptText: text,
      segments,
      cues,
      meta: {
        kind: 'voiceover-sync',
        model: job.script_model || null,
        voiceId: voice.voiceId,
        voiceoverDurationSeconds: roundedDuration
      }
    });
    publishStep(job.id, 'captions', 'completed', `${cues.length} segmen · sinkron ${durationSeconds.toFixed(1)} dtk`);

    const updated = stateStore.updateJob(job.id, {
      voiceover_path: voiceAbs,
      voiceover_duration_seconds: roundedDuration,
      voiceover_voice_id: voice.voiceId,
      voiceover_model_id: voice.modelId,
      voiceover_bytes: voice.bytes,
      voiceover_generated_at: new Date().toISOString(),
      captions_ass_path: artifacts.assPath,
      captions_srt_path: artifacts.srtPath,
      captions_cues: cues.length,
      status: 'SCRIPT_READY',
      last_error: '',
      final_video_path: '',
      render_encoder: '',
      rendered_at: '',
      render_subtitle_type: '',
      render_subtitle_path: ''
    });

    publishStep(job.id, 'voiceover', 'completed', `${durationSeconds.toFixed(1)} dtk · ${voice.voiceId}`);
    logStep(job.id, 'voiceover', `Voiceover tersimpan: ${voiceAbs} (${durationSeconds.toFixed(1)} dtk, ${voice.voiceId}).`);

    task.update(94, { stage: 'sheets', detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...' });
    const sync = await syncSheets(updated, 'production');
    task.complete(`Voiceover siap · ${durationSeconds.toFixed(2)} dtk · ${cues.length} cue subtitle`);
    events.publish('produce.voiceover.ready', {
      jobId: updated.id, title: updated.title, durationSeconds: roundedDuration
    });
    return {
      job: updated,
      voice: {
        durationSeconds: roundedDuration,
        voiceId: voice.voiceId,
        modelId: voice.modelId,
        bytes: voice.bytes,
        attempts: voice.attempts
      },
      captions: {
        count: cues.length,
        assPath: artifacts.assPath,
        srtPath: artifacts.srtPath
      },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  } catch (error) {
    task.fail(error);
    await markFailed(job.id, 'voiceover', error);
    throw toAppError(error, 'VOICEOVER_FAILED', 'Pembuatan voiceover gagal');
  }
}

export async function runVoiceoverStep(jobId) {
  return withJobLock(jobId, 'voiceover', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['SCRIPT_READY', 'EDITED', 'FAILED'], 'Membuat voiceover');
    return runVoiceoverCore(job);
  });
}

// ---------------------------------------------------------------------------
// Langkah 3: Render final FFmpeg (antrean serial di dalam ffmpeg.js)
// ---------------------------------------------------------------------------
async function runRenderCore(job, editOptions = {}) {
  const rawAbs = job.local_path ? path.resolve(job.local_path) : '';
  if (!rawAbs || !fs.existsSync(rawAbs)) {
    throw new AppError('File video mentah tidak ditemukan. Jalankan scrape ulang.', {
      code: 'RAW_NOT_FOUND', status: 422
    });
  }

  const edit = normalizeEditOptions(editOptions);
  const preset = loadPreset();
  const paths = resolveJobPaths(job);
  const finalRel = preset.output?.finalFile || 'final/ready_to_upload.mp4';

  publishStep(job.id, 'render', 'queued');
  logStep(job.id, 'render', 'Render / edit video final masuk antrean (otomatis ganti audio dengan voiceover ElevenLabs bila assets/voiceover.mp3 ada + trim outro + B-roll produk; maksimal 1 job aktif)...');

  try {
    const result = await renderVideo({
      jobId: job.id,
      jobDir: paths.jobDir,
      rawInput: job.local_path,
      outputPath: finalRel,
      preset,
      preferredEncoder: env.preferredEncoder,
      edit,
      onStart: () => publishStep(job.id, 'render', 'started'),
      onAttempt: (attempt) => {
        events.publish('render.attempt', {
          jobId: job.id,
          encoder: attempt.encoder,
          ok: attempt.ok,
          durationMs: attempt.durationMs,
          error: attempt.error || null
        });
      }
    });

    const updated = stateStore.updateJob(job.id, {
      final_video_path: result.outputPath,
      render_encoder: result.encoder,
      rendered_at: new Date().toISOString(),
      render_subtitle_type: result.subtitle?.type || '',
      render_subtitle_path: result.subtitle?.path || '',
      render_bgm_used: result.bgm && !edit.muteAudio ? result.bgm : '',
      render_edit: result.edit || edit,
      edit_trim_start: edit.trimStart,
      edit_trim_end: result.trim?.requestedEnd ?? edit.trimEnd,
      edit_mute_audio: edit.muteAudio,
      status: 'EDITED',
      last_error: ''
    });

    publishStep(job.id, 'render', 'completed', `${result.encoder} · ${(result.durationMs / 1000).toFixed(1)} dtk`);
    logStep(job.id, 'render', `Video final siap: ${result.outputPath} (${result.encoder}, ${result.voiceover ? 'voiceover ElevenLabs' : 'tanpa voiceover'}${result.productBroll ? `, B-roll ${result.productBroll.path}` : ''}). Status EDITED.`);

    const sync = await syncSheets(updated, 'production');
    events.publish('produce.render.ready', {
      jobId: updated.id, title: updated.title, encoder: result.encoder
    });

    return {
      job: updated,
      render: {
        encoder: result.encoder,
        durationMs: result.durationMs,
        sizeBytes: result.sizeBytes,
        attempts: result.attempts,
        probes: result.probes,
        subtitle: result.subtitle,
        bgm: result.bgm,
        voiceover: result.voiceover || null,
        productBroll: result.productBroll || null,
        trim: result.trim || null,
        edit: result.edit || edit
      },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  } catch (error) {
    await markFailed(job.id, 'render', error);
    throw toAppError(error, 'RENDER_FAILED', 'Render video final gagal');
  }
}

export async function runRenderStep(jobId, editOptions = {}) {
  return withJobLock(jobId, 'render', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'], 'Edit / render video final');
    return runRenderCore(job, editOptions);
  });
}

// ---------------------------------------------------------------------------
// B-Roll Visual Produk: unggah assets/product_broll.<mp4|jpg|...> ke folder job
// ---------------------------------------------------------------------------
const PRODUCT_BROLL_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.jpg', '.jpeg', '.png', '.webp']);

function findProductBrollFiles(job) {
  const paths = resolveJobPaths(job);
  const files = [];
  for (const name of fs.readdirSync(paths.assetsDir)) {
    if (!/^product_broll\.[a-z0-9]+$/i.test(name)) continue;
    const ext = path.extname(name).toLowerCase();
    if (!PRODUCT_BROLL_EXTENSIONS.has(ext)) continue;
    const abs = path.join(paths.assetsDir, name);
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) files.push({ abs, name, ext, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // abaikan file yang tidak bisa dibaca
    }
  }
  return { paths, files };
}

export function getProductBrollInfo(jobId) {
  const job = getJobOrThrow(jobId);
  const { paths, files } = findProductBrollFiles(job);
  const file = files[0] || null;
  return {
    jobId: job.id,
    product_broll: file ? {
      path: file.abs,
      relative_path: path.relative(paths.jobDir, file.abs).replace(/\\/g, '/'),
      filename: file.name,
      bytes: file.bytes,
      updated_at: new Date(file.mtimeMs).toISOString()
    } : null
  };
}

export async function saveProductBroll(jobId, buffer, rawFilename = '') {
  return withJobLock(jobId, 'product-broll', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'], 'Mengunggah B-Roll produk');
    const data = Buffer.isBuffer(buffer) ? buffer : (buffer ? Buffer.from(buffer) : null);
    if (!data || !data.length) {
      throw new AppError('File B-Roll produk kosong.', { code: 'INVALID_BROLL_FILE', status: 400 });
    }
    const ext = path.extname(String(rawFilename || '')).toLowerCase();
    if (!PRODUCT_BROLL_EXTENSIONS.has(ext)) {
      throw new AppError(`Format B-Roll tidak didukung (${ext || 'tanpa ekstensi'}). Gunakan mp4/mov/webm/jpg/jpeg/png/webp.`, {
        code: 'INVALID_BROLL_FILE', status: 400
      });
    }

    const { paths, files } = findProductBrollFiles(job);
    const target = resolveInside(paths.assetsDir, `product_broll${ext}`);
    for (const file of files) {
      if (path.resolve(file.abs) !== path.resolve(target)) fs.rmSync(file.abs, { force: true });
    }
    fs.writeFileSync(target, data);
    const now = new Date().toISOString();
    const updated = stateStore.updateJob(job.id, {
      product_broll_path: target,
      product_broll_filename: path.basename(target),
      product_broll_bytes: data.length,
      product_broll_updated_at: now,
      last_error: ''
    });

    logStep(job.id, 'render', `B-Roll visual produk disimpan: ${target} (${(data.length / (1024 * 1024)).toFixed(2)} MB). Akan tampil di 5 detik terakhir saat render.`, {
      productBroll: path.basename(target)
    });
    const task = createProgress({
      jobId: job.id,
      step: 'broll',
      label: 'B-Roll Produk Tersimpan',
      estimatedMs: 5000,
      stage: 'sheets',
      detail: 'Sinkron Google Sheets (ContentQueue & ScrapeDocumentation)...'
    });
    const sync = await syncSheets(updated, 'production');
    task.complete(`B-Roll siap: ${path.basename(target)} · ${(data.length / (1024 * 1024)).toFixed(2)} MB`);
    events.publish('produce.product_broll.saved', {
      jobId: updated.id, filename: path.basename(target), bytes: data.length
    });

    return {
      ok: true,
      job: updated,
      product_broll: {
        path: target,
        relative_path: path.relative(paths.jobDir, target).replace(/\\/g, '/'),
        filename: path.basename(target),
        bytes: data.length,
        updated_at: now
      },
      sheets: sync.sheets,
      documentation: sync.documentation,
      warnings: sync.warnings
    };
  });
}

export async function deleteProductBroll(jobId) {
  return withJobLock(jobId, 'product-broll', async () => {
    const job = getJobOrThrow(jobId);
    const { files } = findProductBrollFiles(job);
    for (const file of files) fs.rmSync(file.abs, { force: true });
    const updated = stateStore.updateJob(job.id, {
      product_broll_path: '',
      product_broll_filename: '',
      product_broll_bytes: 0,
      product_broll_updated_at: new Date().toISOString()
    });
    logStep(job.id, 'render', 'B-Roll visual produk dihapus dari folder job.');
    const sync = await syncSheets(updated, 'production');
    events.publish('produce.product_broll.deleted', { jobId: updated.id });
    return { ok: true, job: updated, sheets: sync.sheets, documentation: sync.documentation, warnings: sync.warnings };
  });
}

// ---------------------------------------------------------------------------
// Pipeline penuh alur baru (Scrape -> Edit Video -> Publish):
// metadata AI multi-platform (Gemini) -> edit/render video final (FFmpeg, TANPA voiceover).
// Alias /api/produce/:jobId/all dan endpoint lama /api/produce/:jobId/produce.
// ---------------------------------------------------------------------------
export async function produceJob(jobId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const topic = typeof opts.topic === 'string' ? opts.topic.trim() : '';
  const editSource = opts.edit && typeof opts.edit === 'object' ? opts.edit : opts;
  return withJobLock(jobId, 'all', async () => {
    const job = getJobOrThrow(jobId);
    assertJobStatus(job, ['DOWNLOADED', 'SCRIPT_READY', 'FAILED'], 'Edit video otomatis');

    events.publish('produce.started', { jobId, title: job.title, mode: 'metadata-render' });

    const metadataResult = await runMetadataCore(job, { topic });
    const renderResult = await runRenderCore(metadataResult.job, editSource);

    const warnings = [...new Set([
      ...(metadataResult.warnings || []),
      ...(renderResult.warnings || [])
    ])];

    events.publish('produce.completed', {
      jobId,
      encoder: renderResult.render.encoder,
      title: renderResult.job.title
    });

    return {
      job: renderResult.job,
      metadata: metadataResult.metadata,
      script: {
        script_text: metadataResult.job.naskah || '',
        segments: [],
        model: metadataResult.metadata.model,
        attempts: metadataResult.metadata.attempts
      },
      captions: 0,
      render: renderResult.render,
      sheets: renderResult.sheets,
      documentation: renderResult.documentation,
      warnings
    };
  });
}

export { maxSegmentEnd };
