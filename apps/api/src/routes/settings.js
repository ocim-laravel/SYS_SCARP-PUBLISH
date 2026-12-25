import { Router } from 'express';
import { events } from '../services/events.js';
import { getEncoderStatus, getSettingsSnapshot, updateElevenLabsPreset } from '../services/settings.js';

const router = Router();

function isTruthyQuery(value) {
  return ['1', 'true', 'yes', 'ya'].includes(String(value ?? '').trim().toLowerCase());
}

/**
 * GET /api/settings[?probe=1]
 * Status integrasi, encoder GPU, ruang Drive C & D, preset suara ElevenLabs,
 * dan ringkasan config/schedule.json. `probe=1` memaksa uji ulang encoder.
 */
router.get('/settings', async (req, res) => {
  const snapshot = await getSettingsSnapshot({ refreshEncoder: isTruthyQuery(req.query.probe) });
  res.json(snapshot);
});

/** POST /api/settings/probe-encoder - uji ulang encoder (h264_nvenc & fallback). */
router.post('/settings/probe-encoder', async (req, res) => {
  const encoder = await getEncoderStatus({ refresh: true });
  res.json({ ok: true, encoder });
});

/**
 * PUT /api/settings/elevenlabs
 * Body: { voiceId?, stability?, similarityBoost?, style?, useSpeakerBoost?, modelId? }
 * (alias snake_case: voice_id, similarity_boost, use_speaker_boost, model_id)
 */
router.put('/settings/elevenlabs', (req, res) => {
  const result = updateElevenLabsPreset(req.body || {});
  events.publish('settings.updated', {
    section: 'elevenlabs',
    changed: result.changed,
    voiceId: result.elevenlabs.effectiveVoiceId || 'auto',
    stability: result.elevenlabs.stability,
    similarityBoost: result.elevenlabs.similarityBoost
  });
  res.json({ ok: true, ...result });
});

export default router;
