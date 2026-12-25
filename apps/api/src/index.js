import { createApp } from './app.js';
import { env } from './config/env.js';
import { getBinaryStatus } from './utils/binaries.js';
import { getScrapeQueueStatus } from './services/ytdlp.js';
import { loadPreset } from './services/ffmpeg.js';
import * as sheets from './services/sheets.js';
import { loadScheduleConfig } from './services/scheduler.js';
// Modul 3 (Publish & Scheduler) - didaftarkan di sini sesuai Fase 4.
import publishRoutes from './routes/publish.js';
// Bagian 5 (Guardrail: Analytics & Review Loop) - H+1/H+3/H+7 + Winning Hooks.
import analyticsRoutes from './routes/analytics.js';
import { loadWinningHooks } from './services/evaluator.js';

const app = createApp({ extraRouters: [publishRoutes, analyticsRoutes] });
const server = app.listen(env.apiPort, env.apiHost, () => {
  const binaries = getBinaryStatus();
  const sheetsStatus = sheets.isConfigured();
  const scrapeQueue = getScrapeQueueStatus();
  let productionSummary = 'preset tidak terbaca';
  try {
    const preset = loadPreset();
    productionSummary = `Metadata Gemini ${preset.metadata?.model || preset.script?.model || env.geminiModel} (4 platform) -> Edit/Render FFmpeg ${preset.encoders?.preferred || env.preferredEncoder} tanpa voiceover (fallback ${preset.encoders?.fallback || 'libx264'})`;
  } catch (error) {
    productionSummary = `preset error: ${error.message}`;
  }

  let scheduleSummary = 'config/schedule.json tidak terbaca';
  try {
    const schedule = loadScheduleConfig();
    const { catchUp } = schedule;
    scheduleSummary = `${schedule.enabled ? 'aktif' : 'nonaktif'} · jam tayang ${schedule.timeSlots.join(', ')} ${schedule.timezone} · catch-up jeda ${catchUp.minGapMinutes}-${catchUp.maxGapMinutes} menit (maks ${catchUp.maxItemsPerWindow} item)`;
  } catch (error) {
    scheduleSummary = `error: ${error.message}`;
  }

  console.log('');
  console.log('  Affiliate Clipper Suite API');
  console.log(`  http://${env.apiHost}:${env.apiPort}/api/health`);
  console.log(`  Project root : ${env.projectRoot}`);
  console.log(`  Media base   : ${env.mediaBaseDir}`);
  console.log(`  TEMP / cache : ${env.tempDir} · ${env.ytdlpCacheDir}`);
  console.log(`  Encoder      : ${env.preferredEncoder} (fallback libx264, max render aktif: ${env.maxConcurrentRenders})`);
  console.log(`  Scrape       : maks ${scrapeQueue.maxConcurrent} unduhan paralel · retry jaringan maks ${env.ytdlpMaxRetries}x`);
  console.log(`  Produksi     : ${productionSummary}`);
  console.log(`  Publish      : scheduler ${scheduleSummary}`);
  console.log('  Endpoint     : /api/publish/ready · /api/publish/:jobId/schedule · /api/publish/:jobId/mark-posted · /api/media/... · /api/settings');
  console.log('  Analytics    : /api/analytics · /api/analytics/:jobId/evaluate · /api/analytics/:jobId/mark-winning · /api/analytics/winning-hooks');
  try {
    console.log(`  Winning hooks: ${loadWinningHooks().length} referensi (data/state/winning_hooks.json)`);
  } catch {
    // info opsional saat startup
  }
  console.log(`  yt-dlp       : ${binaries.ytdlp.available ? binaries.ytdlp.path : 'TIDAK DITEMUKAN'}`);
  console.log(`  FFmpeg       : ${binaries.ffmpeg.available ? binaries.ffmpeg.path : 'TIDAK DITEMUKAN'}`);
  console.log(`  Gemini       : ${env.geminiApiKey ? `terkonfigurasi (${env.geminiModel})` : 'belum diisi'}`);
  console.log(`  ElevenLabs   : ${env.elevenLabsApiKey ? `terkonfigurasi (${env.elevenLabsModelId})` : 'belum diisi'}`);
  console.log(`  Google Sheets: ${sheetsStatus.configured ? 'terkonfigurasi' : `mode fallback lokal (${sheetsStatus.reason})`}`);
  for (const warning of env.warnings) console.warn(`  [guardrail] ${warning}`);
  console.log('');
});

// Unduhan / render bisa lama; jangan putus request lokal karena timeout bawaan.
server.requestTimeout = 0;
server.headersTimeout = 65_000;
server.timeout = 0;
server.keepAliveTimeout = 65_000;

function shutdown(signal) {
  console.log(`\n[api] Menerima ${signal}, menutup server...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
