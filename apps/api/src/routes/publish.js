import { Router } from 'express';
import {
  getPublishOverview,
  getReadyQueue,
  markJobPosted,
  markPublished,
  openFinalFolder,
  planSchedule,
  scheduleJob
} from '../services/publisher.js';

const router = Router();

// ---------------------------------------------------------------------------
// Modul 3 - Publish & Scheduler (Fase 4)
// ---------------------------------------------------------------------------

/** GET /api/publish/ready - item EDITED, SCHEDULED, POSTED + konfigurasi jadwal. */
router.get('/publish/ready', async (req, res) => {
  res.json(await getReadyQueue());
});

/** POST /api/publish/:jobId/schedule - jadwalkan (manual atau otomatis dari schedule.json). */
router.post('/publish/:jobId/schedule', async (req, res) => {
  const result = await scheduleJob(req.params.jobId, req.body || {});
  res.json(result);
});

/** POST /api/publish/:jobId/mark-posted - tandai sudah diunggah (status POSTED). */
router.post('/publish/:jobId/mark-posted', async (req, res) => {
  const result = await markJobPosted(req.params.jobId, req.body || {});
  res.json(result);
});

/** POST /api/publish/:jobId/open-folder - buka Explorer & sorot final/ready_to_upload.mp4. */
router.post('/publish/:jobId/open-folder', async (req, res) => {
  const result = await openFinalFolder(req.params.jobId);
  res.json(result);
});

// ---------------------------------------------------------------------------
// Kompatibilitas Fase 3 (legacy)
// ---------------------------------------------------------------------------

router.get('/publish', async (req, res) => {
  const overview = await getPublishOverview();
  res.json(overview);
});

router.post('/publish/plan', async (req, res) => {
  const { startAt, intervalMinutes } = req.body || {};
  const result = await planSchedule({ startAt, intervalMinutes });
  res.json(result);
});

router.post('/publish/:id/published', async (req, res) => {
  const { publishUrl, platformVideoId } = req.body || {};
  const result = await markPublished(req.params.id, { publishUrl, platformVideoId });
  res.json(result);
});

export default router;
