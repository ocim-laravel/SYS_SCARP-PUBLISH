import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { isPathInside } from '../utils/paths.js';
import { events } from './events.js';
import { stateStore } from './stateStore.js';
import * as sheets from './sheets.js';
import {
  computeNextScheduleSlot,
  loadScheduleConfig,
  normalizePlatforms
} from './scheduler.js';

/**
 * Modul 3 - Publish & Scheduler.
 *
 * Sumber kebenaran antrean: data/state/queue.db.json (stateStore).
 * Setiap perubahan status (SCHEDULED / POSTED) ditulis ke state lokal lalu
 * disinkronkan ke Google Sheets (ContentQueue + ScrapeDocumentation) atau
 * fallback lokal data/state/sheets_fallback.json bila Sheets belum dikonfigurasi.
 *
 * Upload otomatis ke platform belum diaktifkan: publikasi dilakukan manual
 * (paket konten + buka folder final), lalu status ditandai dari UI.
 */

const POSTED_STATUSES = new Set(['POSTED', 'PUBLISHED']);
const SCHEDULABLE_STATUSES = new Set(['EDITED', 'SCHEDULED']);
const POSTABLE_STATUSES = new Set(['EDITED', 'SCHEDULED', 'POSTED', 'PUBLISHED']);

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isPostedStatus(status) {
  return POSTED_STATUSES.has(String(status || '').toUpperCase());
}

async function readQueue() {
  const localJobs = stateStore.listJobs();
  const warnings = [];
  const config = sheets.isConfigured();

  if (!config.configured) {
    return { jobs: localJobs, source: 'local', warnings };
  }

  try {
    const remote = await sheets.fetchJobs();
    if (!remote.configured) {
      return { jobs: localJobs, source: 'local', warnings: [remote.reason].filter(Boolean) };
    }
    return { jobs: remote.jobs, source: 'google-sheets', warnings };
  } catch (error) {
    warnings.push(`Gagal membaca Google Sheets: ${error.message}. Sementara memakai state lokal.`);
    events.publish('sheets.error', { scope: 'publish', message: error.message });
    return { jobs: localJobs, source: 'local', warnings };
  }
}

async function syncSafe(job, scope) {
  try {
    return await sheets.syncJob(job);
  } catch (error) {
    events.publish('sheets.error', { scope, jobId: job.id, message: error.message });
    return { synced: false, error: error.message };
  }
}

/** Sinkronkan job ke ContentQueue (30 kolom) + ScrapeDocumentation (15 kolom / fallback lokal). */
async function syncJobEverywhere(job, scope = 'publish') {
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

function assertFinalVideo(job) {
  const raw = job?.final_video_path ? String(job.final_video_path) : '';
  if (!raw) {
    throw new AppError('Video final (final/ready_to_upload.mp4) belum tersedia untuk job ini. Render terlebih dahulu di Production Studio.', {
      code: 'FINAL_VIDEO_NOT_FOUND', status: 422
    });
  }
  const absolute = path.resolve(raw);
  const mediaRoot = path.resolve(env.mediaBaseDir);
  if (!isPathInside(absolute, mediaRoot)) {
    throw new AppError('Path video final berada di luar folder media/asset.', { code: 'UNSAFE_PATH', status: 403 });
  }
  let stats;
  try {
    stats = fs.statSync(absolute);
  } catch {
    throw new AppError('File final/ready_to_upload.mp4 tidak ditemukan di disk. Render ulang video di Production Studio.', {
      code: 'FINAL_VIDEO_NOT_FOUND', status: 422
    });
  }
  if (!stats.isFile()) {
    throw new AppError('Path video final bukan file.', { code: 'FINAL_VIDEO_NOT_FOUND', status: 422 });
  }
  return absolute;
}

function resolvePlatforms(input, job, config) {
  const rawInput = input !== undefined
    ? input
    : (Array.isArray(job?.target_platforms) && job.target_platforms.length ? job.target_platforms : undefined);

  if (rawInput !== undefined) {
    const isEmpty = Array.isArray(rawInput) ? rawInput.length === 0 : String(rawInput ?? '').trim() === '';
    if (isEmpty) {
      throw new AppError('Pilih minimal satu platform target (TikTok Affiliate, IG Reels, YouTube Shorts, atau FB Pro).', {
        code: 'PLATFORMS_REQUIRED', status: 400
      });
    }
  }

  const fallback = config.defaultPlatforms?.length ? config.defaultPlatforms : ['tiktok_affiliate', 'ig_reels', 'youtube_shorts'];
  const normalized = normalizePlatforms(rawInput ?? fallback, { strict: true, catalog: config.platforms });
  if (!normalized.length) {
    throw new AppError('Pilih minimal satu platform target.', { code: 'PLATFORMS_REQUIRED', status: 400 });
  }
  return normalized;
}

function parseFutureScheduleAt(value, nowMs) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    throw new AppError('Format scheduleAt tidak valid (gunakan ISO 8601, mis. 2026-12-25T20:00:00+07:00).', {
      code: 'INVALID_SCHEDULE_AT', status: 400
    });
  }
  if (parsed <= nowMs) {
    throw new AppError('Waktu jadwal (scheduleAt) harus di masa depan.', { code: 'INVALID_SCHEDULE_AT', status: 400 });
  }
  return parsed;
}

function normalizePublishUrl(value) {
  const rawUrl = String(value ?? '').trim();
  if (!rawUrl) return '';
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError('URL publikasi tidak valid.', { code: 'INVALID_PUBLISH_URL', status: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new AppError('URL publikasi harus http atau https.', { code: 'INVALID_PUBLISH_URL', status: 400 });
  }
  return parsed.toString();
}

function parsePublishedAt(value, fallbackMs) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return new Date(fallbackMs).toISOString();
  }
  const parsed = Date.parse(String(value));
  if (!Number.isFinite(parsed)) {
    throw new AppError('Format publishedAt tidak valid (gunakan ISO 8601).', { code: 'INVALID_PUBLISHED_AT', status: 400 });
  }
  return new Date(parsed).toISOString();
}

// ---------------------------------------------------------------------------
// Modul 3 - Fase 4: antrean siap tayang, jadwalkan, tandai posted, buka folder
// ---------------------------------------------------------------------------

/**
 * GET /api/publish/ready
 * Ringkasan antrean Modul 3 dari queue.db.json: item EDITED (siap tayang),
 * SCHEDULED (terjadwal), POSTED/PUBLISHED (riwayat), plus konfigurasi jadwal.
 */
export async function getReadyQueue() {
  const config = loadScheduleConfig();
  const warnings = [...(config.warnings || [])];
  const jobs = stateStore.listJobs();

  const ready = jobs
    .filter((job) => job.status === 'EDITED')
    .sort((a, b) => timestamp(a.rendered_at || a.updated_at) - timestamp(b.rendered_at || b.updated_at));

  const sortTime = (value) => {
    const parsed = timestamp(value);
    return parsed > 0 ? parsed : Number.MAX_SAFE_INTEGER;
  };

  const scheduled = jobs
    .filter((job) => job.status === 'SCHEDULED')
    .sort((a, b) => sortTime(a.schedule_at) - sortTime(b.schedule_at));

  const posted = jobs
    .filter((job) => isPostedStatus(job.status))
    .sort((a, b) => timestamp(b.posted_at || b.published_at || b.updated_at) - timestamp(a.posted_at || a.published_at || a.updated_at))
    .slice(0, 100);

  const sheetsStatus = sheets.isConfigured();
  if (!sheetsStatus.configured && sheetsStatus.reason) warnings.push(sheetsStatus.reason);

  return {
    ok: true,
    time: new Date().toISOString(),
    source: 'queue.db.json',
    sheets: { configured: sheetsStatus.configured, reason: sheetsStatus.reason || null },
    config: {
      enabled: config.enabled,
      timezone: config.timezone,
      timeSlots: config.timeSlots,
      activeDays: config.activeDays,
      minLeadMinutes: config.minLeadMinutes,
      catchUp: config.catchUp,
      defaultPlatforms: config.defaultPlatforms
    },
    platforms: config.platforms,
    ready,
    scheduled,
    posted,
    counts: { ready: ready.length, scheduled: scheduled.length, posted: posted.length },
    warnings: [...new Set(warnings.filter(Boolean))],
    automatedUpload: false
  };
}

/**
 * POST /api/publish/:jobId/schedule
 * Body: { scheduleAt?: ISO, platforms?: string[], platformTargets?: string[], accountId?, note? }
 * Tanpa scheduleAt -> slot dihitung otomatis dari config/schedule.json
 * (jam tayang pilihan atau catch-up dengan jeda 15-30 menit).
 */
export async function scheduleJob(jobId, payload = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!SCHEDULABLE_STATUSES.has(job.status)) {
    throw new AppError(`Job berstatus ${job.status}; hanya EDITED atau SCHEDULED yang bisa dijadwalkan.`, {
      code: 'INVALID_JOB_STATUS', status: 409
    });
  }

  assertFinalVideo(job);

  const config = loadScheduleConfig();
  const platforms = resolvePlatforms(
    body.platforms !== undefined ? body.platforms : body.platformTargets,
    job,
    config
  );

  const nowMs = Date.now();
  const explicitMs = parseFutureScheduleAt(body.scheduleAt, nowMs);

  let plan;
  if (explicitMs !== null) {
    plan = {
      scheduleAt: new Date(explicitMs).toISOString(),
      mode: 'manual',
      runId: null,
      gapMinutes: null,
      nextPreferredAt: null,
      reason: 'Jadwal manual yang dipilih pengguna.'
    };
  } else {
    const otherJobs = stateStore.listJobs().filter((item) => item.id !== jobId);
    plan = computeNextScheduleSlot({ config, now: new Date(nowMs), jobs: otherJobs });
  }

  const saved = stateStore.updateJob(jobId, {
    status: 'SCHEDULED',
    schedule_at: plan.scheduleAt,
    schedule_mode: plan.mode,
    schedule_run_id: plan.runId || '',
    schedule_gap_minutes: plan.gapMinutes ?? null,
    schedule_reason: plan.reason || '',
    schedule_set_at: new Date(nowMs).toISOString(),
    schedule_account_id: String(body.accountId || '').trim(),
    target_platforms: platforms,
    last_error: ''
  });

  const sync = await syncJobEverywhere(saved, 'publish');

  events.publish('publish.scheduled', {
    jobId: saved.id,
    title: saved.title || saved.id,
    scheduleAt: saved.schedule_at,
    mode: plan.mode,
    runId: plan.runId || null,
    gapMinutes: plan.gapMinutes ?? null,
    platforms
  });

  return {
    ok: true,
    job: saved,
    schedule: {
      scheduleAt: saved.schedule_at,
      mode: plan.mode,
      runId: plan.runId || null,
      gapMinutes: plan.gapMinutes ?? null,
      nextPreferredAt: plan.nextPreferredAt || null,
      reason: plan.reason || ''
    },
    platforms,
    ...sync
  };
}

/**
 * POST /api/publish/:jobId/mark-posted
 * Body: { publishUrl?, platformVideoId?, platforms?, platformTargets?, publishedAt?, note? }
 * Mengubah status menjadi POSTED (queue.db.json + Google Sheets / fallback).
 */
export async function markJobPosted(jobId, payload = {}) {
  const body = payload && typeof payload === 'object' ? payload : {};
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!POSTABLE_STATUSES.has(job.status)) {
    throw new AppError(`Job berstatus ${job.status}; hanya EDITED/SCHEDULED/POSTED yang bisa ditandai Posted.`, {
      code: 'INVALID_JOB_STATUS', status: 409
    });
  }

  const config = loadScheduleConfig();
  const platforms = resolvePlatforms(
    body.platforms !== undefined ? body.platforms : body.platformTargets,
    job,
    config
  );
  const normalizedUrl = normalizePublishUrl(body.publishUrl);
  const nowMs = Date.now();
  const publishedAt = parsePublishedAt(body.publishedAt, nowMs);

  const saved = stateStore.updateJob(jobId, {
    status: 'POSTED',
    published_at: publishedAt,
    posted_at: publishedAt,
    publish_url: normalizedUrl || job.publish_url || '',
    platform_video_id: String(body.platformVideoId ?? job.platform_video_id ?? '').trim(),
    target_platforms: platforms,
    publish_attempts: Number(job.publish_attempts || 0) + 1,
    ...(body.note ? { publish_note: String(body.note).slice(0, 500) } : {}),
    last_error: ''
  });

  const sync = await syncJobEverywhere(saved, 'publish');

  events.publish('publish.posted', {
    jobId: saved.id,
    title: saved.title || saved.id,
    publishUrl: saved.publish_url || '',
    platforms,
    publishedAt
  });

  return {
    ok: true,
    job: saved,
    platforms,
    ...sync
  };
}

/**
 * POST /api/publish/:jobId/open-folder
 * Membuka Windows Explorer (atau file manager setara) dan menyorot
 * final/ready_to_upload.mp4. Path selalu diturunkan dari state job (bukan input klien).
 */
export async function openFinalFolder(jobId) {
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  const finalPath = assertFinalVideo(job);
  const folder = path.dirname(finalPath);

  let command;
  let args;
  let options = { detached: true, stdio: 'ignore' };

  if (process.platform === 'win32') {
    command = 'explorer.exe';
    args = [`/select,"${finalPath}"`];
    options = { ...options, windowsVerbatimArguments: true, windowsHide: false };
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = ['-R', finalPath];
  } else {
    command = 'xdg-open';
    args = [folder];
  }

  await new Promise((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawn(command, args, options);
    } catch (error) {
      reject(new AppError(`Gagal membuka folder: ${error.message}`, { code: 'FOLDER_OPEN_FAILED', status: 500 }));
      return;
    }

    const finish = (error) => {
      if (settled) return;
      settled = true;
      child.unref();
      if (error) {
        reject(new AppError(`Gagal membuka folder di file manager: ${error.message}`, { code: 'FOLDER_OPEN_FAILED', status: 500 }));
      } else {
        resolve();
      }
    };

    child.once('error', finish);
    child.once('spawn', () => setTimeout(() => finish(null), 120));
  });

  events.publish('publish.folder.opened', {
    jobId: job.id,
    title: job.title || job.id,
    folder,
    file: finalPath
  });

  return {
    ok: true,
    opened: true,
    jobId: job.id,
    folder,
    file: finalPath,
    platforms: Array.isArray(job.target_platforms) ? job.target_platforms : []
  };
}

// ---------------------------------------------------------------------------
// Kompatibilitas Fase 3 (legacy): GET /api/publish, /api/publish/plan, /api/publish/:id/published
// ---------------------------------------------------------------------------

/**
 * Ringkasan antrean publish dari Google Sheets (fallback state lokal).
 */
export async function getPublishOverview() {
  const { jobs, source, warnings } = await readQueue();
  const edited = jobs
    .filter((job) => job.status === 'EDITED')
    .sort((a, b) => timestamp(a.rendered_at || a.updated_at) - timestamp(b.rendered_at || b.updated_at));
  const scheduled = jobs
    .filter((job) => job.status === 'SCHEDULED')
    .sort((a, b) => timestamp(a.schedule_at) - timestamp(b.schedule_at));
  const published = jobs
    .filter((job) => isPostedStatus(job.status))
    .sort((a, b) => timestamp(b.posted_at || b.published_at) - timestamp(a.posted_at || a.published_at))
    .slice(0, 50);

  return {
    source,
    warnings,
    edited,
    scheduled,
    published,
    counts: {
      edited: edited.length,
      scheduled: scheduled.length,
      published: published.length,
      posted: published.length
    },
    automatedUpload: false
  };
}

export async function planSchedule({ startAt, intervalMinutes = 30 } = {}) {
  const interval = Number(intervalMinutes);
  if (!Number.isFinite(interval) || interval < 1 || interval > 1440) {
    throw new AppError('intervalMinutes harus antara 1 dan 1440 menit.', {
      code: 'INVALID_SCHEDULE_INTERVAL',
      status: 400
    });
  }

  const now = Date.now();
  let requestedStart = now + 10 * 60_000;
  if (startAt !== undefined && startAt !== null && String(startAt).trim() !== '') {
    const parsed = Date.parse(String(startAt));
    if (!Number.isFinite(parsed)) {
      throw new AppError('Format startAt tidak valid (gunakan ISO 8601).', {
        code: 'INVALID_START_AT',
        status: 400
      });
    }
    requestedStart = parsed;
  }

  const { jobs, source, warnings } = await readQueue();
  const existingScheduledTimes = jobs
    .filter((job) => job.status === 'SCHEDULED' && job.schedule_at)
    .map((job) => timestamp(job.schedule_at))
    .filter((value) => value > 0);

  const lastScheduled = existingScheduledTimes.length ? Math.max(...existingScheduledTimes) : 0;
  let cursor = Math.max(
    requestedStart,
    now + 60_000,
    existingScheduledTimes.length ? lastScheduled + interval * 60_000 : 0
  );
  cursor = Math.ceil(cursor / 60_000) * 60_000;

  const candidates = jobs
    .filter((job) => job.status === 'EDITED')
    .sort((a, b) => timestamp(a.rendered_at || a.updated_at || a.created_at) - timestamp(b.rendered_at || b.updated_at || b.created_at))
    .slice(0, 100);

  const scheduled = [];
  for (const candidate of candidates) {
    const scheduleAt = new Date(cursor).toISOString();
    cursor += interval * 60_000;

    const existingLocal = stateStore.getJob(candidate.id);
    const next = {
      ...(existingLocal || {}),
      ...candidate,
      schedule_at: scheduleAt,
      schedule_mode: 'legacy-plan',
      status: 'SCHEDULED',
      last_error: '',
      updated_at: new Date().toISOString()
    };
    const saved = stateStore.upsertJob(next);

    const syncResult = await syncSafe(saved, 'publish');
    if (!syncResult.synced) {
      warnings.push(`${saved.title || saved.id}: ${syncResult.reason || syncResult.error || 'gagal sinkron ke Google Sheets'}`);
    }

    events.publish('publish.scheduled', { jobId: saved.id, scheduleAt, mode: 'legacy-plan', title: saved.title });
    scheduled.push(saved);
  }

  return {
    source,
    intervalMinutes: interval,
    scheduled,
    editedRemaining: Math.max(0, jobs.filter((job) => job.status === 'EDITED').length - scheduled.length),
    warnings
  };
}

/**
 * Legacy: menandai item yang sudah diunggah manual sebagai PUBLISHED.
 * Endpoint baru POST /api/publish/:jobId/mark-posted memakai status POSTED.
 */
export async function markPublished(jobId, { publishUrl = '', platformVideoId = '' } = {}) {
  const job = stateStore.getJob(jobId);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${jobId}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!['EDITED', 'SCHEDULED'].includes(job.status)) {
    throw new AppError(`Job berstatus ${job.status}; hanya EDITED/SCHEDULED yang bisa ditandai terbit.`, {
      code: 'INVALID_JOB_STATUS',
      status: 409
    });
  }

  const normalizedUrl = normalizePublishUrl(publishUrl);
  const now = new Date().toISOString();
  const updated = stateStore.updateJob(jobId, {
    status: 'PUBLISHED',
    published_at: now,
    posted_at: now,
    publish_url: normalizedUrl,
    platform_video_id: String(platformVideoId ?? '').trim(),
    publish_attempts: Number(job.publish_attempts || 0) + 1,
    last_error: ''
  });

  const sync = await syncJobEverywhere(updated, 'publish');

  events.publish('publish.published', { jobId: updated.id, publishUrl: normalizedUrl, title: updated.title });
  return { job: updated, ...sync };
}
