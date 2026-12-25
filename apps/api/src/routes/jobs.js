import { Router } from 'express';
import { AppError } from '../utils/errors.js';
import { events } from '../services/events.js';
import { stateStore } from '../services/stateStore.js';
import * as sheets from '../services/sheets.js';

// Catatan: stream video final (/jobs/:id/video) & voiceover (/jobs/:id/voiceover)
// ditangani di routes/media.js bersama endpoint media lokal generik (/api/media/...).

const router = Router();

function docToJob(doc = {}) {
  const relativePath = String(doc.relative_path || '');
  const folder = relativePath.split('/').slice(-3, -2)[0] || '';
  return {
    id: String(doc.job_id || ''),
    source_url: doc.source_url || '',
    source_platform: doc.platform || '',
    source_video_id: '',
    title: doc.custom_title || '',
    custom_title: doc.custom_title || '',
    caption_src: doc.caption_src || '',
    likes: doc.likes,
    comments: doc.comments,
    views: doc.views,
    downloaded_at: doc.timestamp || '',
    session_folder: doc.sesi_folder || '',
    job_folder: folder,
    relative_path: relativePath,
    local_path: doc.local_path || '',
    final_video_path: doc.final_video_path || '',
    status: doc.status || 'DOWNLOADED',
    notes: doc.notes || '',
    updated_at: doc.timestamp || '',
    created_at: doc.timestamp || ''
  };
}

/**
 * GET /api/jobs
 * Default: membaca daftar job dari queue.db.json (stateStore, mirror jobs.json).
 * ?source=sheets   -> baca Google Sheets (ContentQueue) dengan fallback ke queue lokal bila gagal.
 * ?source=fallback -> baca dokumentasi fallback lokal data/state/sheets_fallback.json.
 */
router.get('/jobs', async (req, res) => {
  const source = String(req.query.source || 'local').trim().toLowerCase();
  const status = String(req.query.status || '').trim().toUpperCase();

  let jobs = stateStore.listJobs();
  let origin = 'queue.db.json';
  let warnings = [];

  if (source === 'sheets') {
    try {
      const remote = await sheets.fetchJobs();
      if (remote.configured) {
        jobs = remote.jobs;
        origin = `google-sheets:${remote.sheetName}`;
      } else {
        warnings.push(remote.reason);
      }
    } catch (error) {
      warnings.push(`Gagal membaca Google Sheets: ${error.message}. Memakai queue.db.json.`);
      events.publish('sheets.error', { scope: 'jobs', message: error.message });
    }
  } else if (source === 'fallback') {
    const fallback = sheets.readFallbackDocs();
    jobs = fallback.rows.map(docToJob);
    origin = 'sheets_fallback.json';
  }

  if (status) jobs = jobs.filter((job) => String(job.status || '').toUpperCase() === status);

  res.json({
    jobs,
    count: jobs.length,
    source: origin,
    ...(warnings.length ? { warnings } : {})
  });
});

router.get('/jobs/:id', (req, res) => {
  const job = stateStore.getJob(req.params.id);
  if (!job) {
    throw new AppError(`Job tidak ditemukan: ${req.params.id}`, { code: 'JOB_NOT_FOUND', status: 404 });
  }
  res.json({ job });
});

export default router;
