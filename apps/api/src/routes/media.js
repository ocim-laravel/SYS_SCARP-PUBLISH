import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { isPathInside } from '../utils/paths.js';
import { mimeForFile, resolveMediaFile, sendMediaFile } from '../utils/media.js';
import { stateStore } from '../services/stateStore.js';

const router = Router();

const POST_READY_STATUSES = new Set(['EDITED', 'SCHEDULED', 'POSTED', 'PUBLISHED']);

function streamRelativePath(res, rawPath) {
  const file = resolveMediaFile(rawPath);
  sendMediaFile(res, file);
}

/**
 * GET /api/media?path=<relatif terhadap media/asset>
 * Contoh: /api/media?path=sesi(25.12.2026)/Judul/raw/source.mp4
 */
router.get('/media', (req, res) => {
  const raw = typeof req.query.path === 'string' ? req.query.path : '';
  streamRelativePath(res, raw);
});

/**
 * GET /api/media/<relatif terhadap media/asset>
 * Contoh: /api/media/sesi(25.12.2026)/Judul/final/ready_to_upload.mp4
 * Mendukung Range/206 sehingga video bisa di-seek langsung di browser.
 */
router.get(/^\/media\/(.+)$/, (req, res) => {
  streamRelativePath(res, req.params[0]);
});

function resolveJobFile(job, field, { code, label }) {
  const resolved = job[field] ? path.resolve(job[field]) : '';
  const mediaRoot = path.resolve(env.mediaBaseDir);
  if (!resolved || !isPathInside(resolved, mediaRoot)) {
    throw new AppError(`Path ${label} untuk job ini tidak valid.`, { code: 'UNSAFE_PATH', status: 403 });
  }
  if (!fs.existsSync(resolved)) {
    throw new AppError(`File ${label} tidak ditemukan di disk.`, { code, status: 404 });
  }
  return resolved;
}

/**
 * GET /api/jobs/:id/source-video - stream video sumber hasil scrape (raw) untuk preview/play.
 * Mendukung Range/206 sehingga bisa di-seek langsung di browser pada semua status job.
 */
router.get('/jobs/:id/source-video', (req, res) => {
  const job = stateStore.getJob(req.params.id);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${req.params.id}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  const sourcePath = resolveJobFile(job, 'local_path', { code: 'SOURCE_VIDEO_NOT_FOUND', label: 'video sumber' });
  sendMediaFile(res, {
    absolute: sourcePath,
    mime: mimeForFile(sourcePath),
    name: `source-${String(job.id).slice(0, 8)}${path.extname(sourcePath) || '.mp4'}`
  });
});

/**
 * GET /api/jobs/:id/video - stream final/ready_to_upload.mp4 (Range didukung).
 */
router.get('/jobs/:id/video', (req, res) => {
  const job = stateStore.getJob(req.params.id);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${req.params.id}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!POST_READY_STATUSES.has(job.status)) {
    throw new AppError('Video final belum tersedia untuk job ini.', { code: 'VIDEO_NOT_READY', status: 404 });
  }
  if (!job.final_video_path) {
    throw new AppError('File video final belum dirender untuk job ini.', { code: 'VIDEO_NOT_FOUND', status: 404 });
  }

  const finalPath = resolveJobFile(job, 'final_video_path', { code: 'VIDEO_NOT_FOUND', label: 'video final' });
  sendMediaFile(res, {
    absolute: finalPath,
    mime: 'video/mp4',
    name: `ready_to_upload-${String(job.id).slice(0, 8)}.mp4`
  });
});

/**
 * GET /api/jobs/:id/voiceover - stream assets/voiceover.mp3 untuk pratinjau audio.
 */
router.get('/jobs/:id/voiceover', (req, res) => {
  const job = stateStore.getJob(req.params.id);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${req.params.id}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  if (!job.voiceover_path) {
    throw new AppError('Voiceover belum dibuat untuk job ini.', { code: 'VOICEOVER_NOT_FOUND', status: 404 });
  }
  const voicePath = resolveJobFile(job, 'voiceover_path', { code: 'VOICEOVER_NOT_FOUND', label: 'voiceover' });
  sendMediaFile(res, {
    absolute: voicePath,
    mime: 'audio/mpeg',
    name: `voiceover-${String(job.id).slice(0, 8)}.mp3`
  });
});

export default router;
