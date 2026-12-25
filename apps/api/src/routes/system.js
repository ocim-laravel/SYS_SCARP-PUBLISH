import { Router } from 'express';
import { env } from '../config/env.js';
import { getBinaryStatus } from '../utils/binaries.js';
import { loadPreset } from '../services/ffmpeg.js';
import { renderQueue } from '../services/renderQueue.js';
import { stateStore } from '../services/stateStore.js';
import { events } from '../services/events.js';
import { getScrapeQueueStatus } from '../services/ytdlp.js';
import * as sheets from '../services/sheets.js';
import { loadWinningHooks } from '../services/evaluator.js';

const router = Router();

function getPresetInfo() {
  try {
    const preset = loadPreset();
    return {
      valid: true,
      profile: preset.profile || null,
      width: preset.video?.width || null,
      height: preset.video?.height || null,
      fps: preset.video?.fps || null,
      preferred: preset.encoders?.preferred || null,
      fallback: preset.encoders?.fallback || null
    };
  } catch (error) {
    return { valid: false, error: error.message };
  }
}

function getCounts(jobs) {
  return jobs.reduce((counts, job) => {
    const status = job.status || 'UNKNOWN';
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, {});
}

router.get('/health', (req, res) => {
  res.json({
    ok: true,
    name: 'affiliate-clipper-suite-api',
    version: '0.2.0',
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime())
  });
});

router.get('/status', (req, res) => {
  const jobs = stateStore.listJobs();
  let winningHooks = 0;
  try {
    winningHooks = loadWinningHooks().length;
  } catch {
    winningHooks = 0;
  }
  res.json({
    ok: true,
    time: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    capabilities: {
      binaries: getBinaryStatus(),
      gemini: { configured: Boolean(env.geminiApiKey), model: env.geminiModel },
      elevenlabs: {
        configured: Boolean(env.elevenLabsApiKey),
        voiceId: env.elevenLabsVoiceId || null,
        modelId: env.elevenLabsModelId
      },
      sheets: sheets.isConfigured(),
      encoder: env.preferredEncoder,
      maxConcurrentRenders: env.maxConcurrentRenders,
      maxConcurrentScrapes: env.maxConcurrentScrapes,
      scrapeQueue: getScrapeQueueStatus(),
      ytdlpMaxRetries: env.ytdlpMaxRetries,
      analytics: {
        winningHooks,
        reviewMilestones: ['h1', 'h3', 'h7'],
        winningHooksPath: 'data/state/winning_hooks.json'
      }
    },
    preset: getPresetInfo(),
    renderQueue: renderQueue.getStatus(),
    jobs: {
      total: jobs.length,
      counts: getCounts(jobs)
    },
    paths: {
      projectRoot: env.projectRoot,
      mediaBaseDir: env.mediaBaseDir,
      tempDir: env.tempDir,
      ytdlpCacheDir: env.ytdlpCacheDir,
      stateDir: env.stateDir
    },
    warnings: env.warnings,
    recentEvents: events.getRecent(30)
  });
});

export default router;
