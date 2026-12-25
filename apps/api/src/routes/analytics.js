import { Router } from 'express';
import {
  getAnalyticsOverview,
  loadWinningHooks,
  markWinningContent,
  removeWinningHook,
  updateEvaluation
} from '../services/evaluator.js';

const router = Router();

// ---------------------------------------------------------------------------
// Bagian 5 - Analytics & Review Loop (H+1 / H+3 / H+7 + Winning Hooks)
// ---------------------------------------------------------------------------

/** GET /api/analytics - ringkasan review loop, antrean video POSTED, koleksi winning hooks. */
router.get('/analytics', async (req, res) => {
  res.json(await getAnalyticsOverview());
});

/** GET /api/analytics/winning-hooks - koleksi referensi pola hook pemenang aktif. */
router.get('/analytics/winning-hooks', (req, res) => {
  const hooks = loadWinningHooks();
  res.json({ ok: true, count: hooks.length, winningHooks: hooks });
});

/** DELETE /api/analytics/winning-hooks/:hookId - hapus referensi winning hook (id atau job_id). */
router.delete('/analytics/winning-hooks/:hookId', async (req, res) => {
  const result = await removeWinningHook(req.params.hookId);
  res.json(result);
});

/**
 * POST /api/analytics/:jobId/evaluate
 * Body: { milestone?: 'h1'|'h3'|'h7', views?, likes?, comments?, clicks?, status_performa?, note? }
 */
router.post('/analytics/:jobId/evaluate', async (req, res) => {
  const result = await updateEvaluation(req.params.jobId, req.body || {});
  res.json(result);
});

/** POST /api/analytics/:jobId/mark-winning - tandai video pemenang & ekstrak pola hook. */
router.post('/analytics/:jobId/mark-winning', async (req, res) => {
  const result = await markWinningContent(req.params.jobId, req.body || {});
  res.json(result);
});

export default router;
