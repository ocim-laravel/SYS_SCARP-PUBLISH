import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const derivedProjectRoot = path.resolve(__dirname, '../../../..');

// Muat .env dari root proyek sebelum membaca process.env (dotenv tidak menimpa env yang sudah ada).
const envFile = path.join(derivedProjectRoot, '.env');
if (fs.existsSync(envFile)) {
  try {
    dotenv.config({ path: envFile, quiet: true });
  } catch (error) {
    console.warn(`[env] Gagal memuat .env via dotenv: ${error.message}`);
    if (typeof process.loadEnvFile === 'function') {
      try {
        process.loadEnvFile(envFile);
      } catch (fallbackError) {
        console.warn(`[env] Fallback loadEnvFile juga gagal: ${fallbackError.message}`);
      }
    }
  }
}

const rawProjectRoot = (process.env.PROJECT_ROOT || '').trim();
const projectRoot = rawProjectRoot ? path.resolve(rawProjectRoot) : derivedProjectRoot;

function resolveFromRoot(value, fallbackRelative) {
  const raw = String(value || '').trim() || fallbackRelative;
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(projectRoot, raw);
}

function toPositiveInt(value, fallback, { min = 1, max = 65535 } = {}) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

const warnings = [];

const rawPort = process.env.API_PORT;
const apiPort = toPositiveInt(rawPort, 4000);
if (rawPort && String(apiPort) !== String(rawPort).trim()) {
  warnings.push(`API_PORT="${rawPort}" tidak valid; memakai ${apiPort}.`);
}

const rawWebPort = process.env.WEB_PORT;
const webPort = toPositiveInt(rawWebPort, 5173);
if (rawWebPort && String(webPort) !== String(rawWebPort).trim()) {
  warnings.push(`WEB_PORT="${rawWebPort}" tidak valid; memakai ${webPort}.`);
}

const rawEncoder = (process.env.PREFERRED_ENCODER || 'h264_nvenc').trim().toLowerCase();
let preferredEncoder = 'h264_nvenc';
if (rawEncoder === 'libx264') {
  preferredEncoder = 'libx264';
} else if (rawEncoder !== 'h264_nvenc') {
  warnings.push(`PREFERRED_ENCODER="${rawEncoder}" tidak didukung; dipaksa h264_nvenc (fallback libx264). AV1 tidak dipakai.`);
}

const requestedRenders = Number.parseInt(process.env.MAX_CONCURRENT_RENDERS || '1', 10);
if (requestedRenders !== 1) {
  warnings.push(`MAX_CONCURRENT_RENDERS=${process.env.MAX_CONCURRENT_RENDERS || ''} diabaikan; antrean render dibatasi 1 job aktif.`);
}

// Modul 1: maksimal 2 unduhan paralel (guardrail Drive D / jaringan).
const rawMaxScrapes = process.env.MAX_CONCURRENT_SCRAPES;
let maxConcurrentScrapes = 2;
if (rawMaxScrapes !== undefined && String(rawMaxScrapes).trim() !== '') {
  const parsed = Number.parseInt(String(rawMaxScrapes), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    warnings.push(`MAX_CONCURRENT_SCRAPES="${rawMaxScrapes}" tidak valid; memakai 2.`);
  } else if (parsed > 2) {
    maxConcurrentScrapes = 2;
    warnings.push(`MAX_CONCURRENT_SCRAPES=${parsed} dibatasi menjadi 2 (maksimal 2 unduhan paralel).`);
  } else {
    maxConcurrentScrapes = parsed;
  }
}

// Modul 1: retry otomatis untuk timeout/network, maksimal 2 kali.
const rawMaxRetries = process.env.YTDLP_MAX_RETRIES;
let ytdlpMaxRetries = 2;
if (rawMaxRetries !== undefined && String(rawMaxRetries).trim() !== '') {
  const parsed = Number.parseInt(String(rawMaxRetries), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    warnings.push(`YTDLP_MAX_RETRIES="${rawMaxRetries}" tidak valid; memakai 2.`);
  } else {
    ytdlpMaxRetries = Math.min(parsed, 2);
    if (parsed > 2) warnings.push(`YTDLP_MAX_RETRIES=${parsed} dibatasi menjadi 2.`);
  }
}

function boundedInt(value, fallback, { min, max }) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export const env = Object.freeze({
  projectRoot,
  mediaBaseDir: resolveFromRoot(process.env.MEDIA_BASE_DIR, 'media/asset'),
  tempDir: resolveFromRoot(process.env.TEMP_DIR, 'data/temp'),
  ytdlpCacheDir: resolveFromRoot(process.env.YTDLP_CACHE_DIR, 'data/cache/yt-dlp'),
  presetPath: resolveFromRoot(process.env.PRESETS_PATH, 'config/presets.json'),
  scheduleConfigPath: resolveFromRoot(process.env.SCHEDULE_CONFIG_PATH, 'config/schedule.json'),
  accountsExamplePath: path.join(projectRoot, 'config', 'accounts.example.json'),
  sheetsSchemaPath: path.join(projectRoot, 'scripts', 'backup-sheets-schema.json'),
  stateDir: resolveFromRoot(process.env.STATE_DIR, 'data/state'),

  apiHost: (process.env.API_HOST || '127.0.0.1').trim(),
  apiPort,
  webPort,

  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
  geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
  elevenLabsApiKey: (process.env.ELEVENLABS_API_KEY || '').trim(),
  elevenLabsVoiceId: (process.env.ELEVENLABS_VOICE_ID || '').trim(),
  elevenLabsModelId: (process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim(),

  googleSheetsId: (process.env.GOOGLE_SHEETS_ID || '').trim(),
  googleApplicationCredentials: resolveFromRoot(process.env.GOOGLE_APPLICATION_CREDENTIALS, 'config/google-service-account.json'),
  ytdlpCookiesPath: resolveFromRoot(process.env.YTDLP_COOKIES_PATH, 'config/cookies.txt'),

  ytDlpPath: (process.env.YTDLP_PATH || '').trim(),
  ffmpegPath: (process.env.FFMPEG_PATH || '').trim(),
  ffprobePath: (process.env.FFPROBE_PATH || '').trim(),

  maxConcurrentScrapes,
  ytdlpMaxRetries,
  ytdlpRetryDelayMs: boundedInt(process.env.YTDLP_RETRY_DELAY_MS, 1500, { min: 0, max: 60_000 }),
  ytdlpMetadataTimeoutMs: boundedInt(process.env.YTDLP_METADATA_TIMEOUT_MS, 180_000, { min: 1000, max: 900_000 }),
  ytdlpDownloadTimeoutMs: boundedInt(process.env.YTDLP_DOWNLOAD_TIMEOUT_MS, 45 * 60 * 1000, { min: 1000, max: 4 * 60 * 60 * 1000 }),

  preferredEncoder,
  maxConcurrentRenders: 1,
  warnings
});

// Proteksi Drive C: TEMP/TMP proses API & child process (yt-dlp/ffmpeg) diarahkan ke Drive D.
for (const key of ['TEMP', 'TMP', 'TMPDIR']) {
  process.env[key] = env.tempDir;
}
process.env.YTDLP_CACHE_DIR = env.ytdlpCacheDir;

// Pastikan folder kerja Drive D sudah ada sedini mungkin (best-effort).
for (const dir of [env.tempDir, env.ytdlpCacheDir, env.mediaBaseDir, env.stateDir]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    warnings.push(`Gagal membuat folder ${dir}: ${error.message}`);
  }
}

export { projectRoot };
