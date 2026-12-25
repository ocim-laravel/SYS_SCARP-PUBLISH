import express, { Router } from 'express';
import {
  deleteProductBroll,
  getProductBrollInfo,
  produceJob,
  runMetadataStep,
  runRenderStep,
  runScriptStep,
  runVoiceoverStep,
  saveProductBroll,
  updateMetadataManual,
  updateScriptManual
} from '../services/producer.js';

const router = Router();

function pickEditOptions(body = {}) {
  const source = body && typeof body === 'object' ? body : {};
  if (source.edit && typeof source.edit === 'object') return source.edit;
  return {
    trimStart: source.trimStart ?? source.trim_start_seconds,
    trimEnd: source.trimEnd ?? source.trim_end_seconds,
    muteAudio: source.muteAudio ?? source.mute_audio
  };
}

// ---------------------------------------------------------------------------
// Alur baru: Scrape -> Edit Video (metadata Gemini + render FFmpeg tanpa voiceover) -> Publish
// ---------------------------------------------------------------------------

/**
 * POST /api/produce/:jobId/metadata
 * Gemini -> judul, deskripsi, hashtag, keywords, dan meta untuk TikTok Affiliate,
 * IG Reels, YouTube Shorts, FB Pro (assets/metadata.json). Body opsional { topic? }.
 */
router.post('/produce/:jobId/metadata', async (req, res) => {
  const { topic } = req.body || {};
  const result = await runMetadataStep(req.params.jobId, { topic: typeof topic === 'string' ? topic.trim() : '' });
  res.status(201).json(result);
});

/**
 * PATCH /api/produce/:jobId/metadata
 * Simpan editan manual metadata per platform. Body: { platforms: { [platformId]: {...} } }.
 */
router.patch('/produce/:jobId/metadata', async (req, res) => {
  const result = await updateMetadataManual(req.params.jobId, req.body || {});
  res.json(result);
});

/**
 * POST /api/produce/:jobId/render
 * Edit/render video final TANPA voiceover (audio asli dipertahankan / opsional di-mute),
 * trim opsional: body { trimStart?, trimEnd?, muteAudio? } atau { edit: {...} }.
 * FFmpeg (antrean serial, h264_nvenc -> libx264) -> final/ready_to_upload.mp4, status EDITED.
 */
router.post('/produce/:jobId/render', async (req, res) => {
  const result = await runRenderStep(req.params.jobId, pickEditOptions(req.body || {}));
  res.status(201).json(result);
});

/**
 * POST /api/produce/:jobId/all
 * Pipeline otomatis: metadata AI multi-platform -> render video final (tanpa voiceover).
 * Body opsional { topic?, trimStart?, trimEnd?, muteAudio?, edit? }.
 */
router.post('/produce/:jobId/all', async (req, res) => {
  const body = req.body || {};
  const result = await produceJob(req.params.jobId, {
    topic: typeof body.topic === 'string' ? body.topic.trim() : '',
    edit: pickEditOptions(body)
  });
  res.status(201).json(result);
});

// Kompatibilitas UI lama: endpoint pipeline penuh.
router.post('/produce/:jobId/produce', async (req, res) => {
  const body = req.body || {};
  const result = await produceJob(req.params.jobId, {
    topic: typeof body.topic === 'string' ? body.topic.trim() : '',
    edit: pickEditOptions(body)
  });
  res.json(result);
});

// ---------------------------------------------------------------------------
// Legacy: naskah + subtitle + voiceover (dipertahankan untuk kompatibilitas API/test)
// ---------------------------------------------------------------------------

/**
 * POST /api/produce/:jobId/script (legacy)
 * Jalankan Gemini -> naskah + assets/captions.ass + captions.srt, status SCRIPT_READY.
 */
router.post('/produce/:jobId/script', async (req, res) => {
  const { topic } = req.body || {};
  const result = await runScriptStep(req.params.jobId, { topic: typeof topic === 'string' ? topic.trim() : '' });
  res.status(201).json(result);
});

/** PATCH /api/produce/:jobId/script (legacy) - edit naskah manual + regenerate subtitle. */
router.patch('/produce/:jobId/script', async (req, res) => {
  const result = await updateScriptManual(req.params.jobId, req.body || {});
  res.json(result);
});

/** POST /api/produce/:jobId/voiceover (legacy) - ElevenLabs -> assets/voiceover.mp3. */
router.post('/produce/:jobId/voiceover', async (req, res) => {
  const result = await runVoiceoverStep(req.params.jobId);
  res.status(201).json(result);
});

/**
 * GET /api/produce/:jobId/product-broll
 * Info file B-Roll visual produk di assets/product_broll.* pada folder job.
 */
router.get('/produce/:jobId/product-broll', (req, res) => {
  res.json(getProductBrollInfo(req.params.jobId));
});

/**
 * POST /api/produce/:jobId/product-broll?filename=product_broll.jpg
 * Body: binary file (image/video). Disimpan sebagai assets/product_broll.<ext>
 * lalu otomatis di-overlay pada 5 detik terakhir saat render video final.
 */
router.post('/produce/:jobId/product-broll', express.raw({ type: () => true, limit: '200mb' }), async (req, res) => {
  const filename = String(req.query.filename || req.headers['x-file-name'] || '').trim();
  const result = await saveProductBroll(req.params.jobId, req.body, decodeURIComponent(filename));
  res.status(201).json(result);
});

/** DELETE /api/produce/:jobId/product-broll - hapus B-Roll visual produk dari folder job. */
router.delete('/produce/:jobId/product-broll', async (req, res) => {
  const result = await deleteProductBroll(req.params.jobId);
  res.json(result);
});

export default router;
