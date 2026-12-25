import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config/env.js';
import { resolveFfmpeg, resolveYtDlp } from '../utils/binaries.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import {
  appendUniqueSuffix,
  buildPathRecord,
  ensureJobFolders,
  getSessionFolder,
  getSessionKey,
  sanitizeFolderName
} from '../utils/pathSanitizer.js';
import { events } from './events.js';
import { createProgress, parseEtaToSeconds } from './progress.js';

/**
 * Modul 1 - Layanan scrape lokal berbasis yt-dlp.
 *
 * - spawn tanpa shell (args array) -> path dengan spasi dan '&' tetap aman.
 * - TEMP/TMP/TMPDIR + cache yt-dlp diarahkan ke Drive D (data/temp, data/cache/yt-dlp).
 * - Video mentah kualitas terbaik (mp4) + info.json mentah disimpan di <job>/raw/.
 * - Auto-retry maksimal 2 kali untuk timeout jaringan / error network.
 * - Setiap langkah & baris log yt-dlp dipublikasikan sebagai event SSE real-time.
 */

const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const RETRYABLE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH'
]);
const RETRYABLE_PATTERN = new RegExp([
  'timed?\\s*out',
  'timeout',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'Temporary failure',
  'Connection reset',
  'network is unreachable',
  'Read timed out',
  'Remote end closed',
  'IncompleteRead',
  'HTTP Error 5\\d\\d',
  'giving up after',
  'Unable to download (?:webpage|video data|JSON)',
  'fragment .*failed',
  'Got error: [45]\\d\\d'
].join('|'), 'i');

const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;

// ---------------------------------------------------------------------------
// Antrean global: maksimal MAX_CONCURRENT_SCRAPES (default & guardrail = 2).
// ---------------------------------------------------------------------------
let activeSlots = 0;
const slotWaiters = [];

export function getScrapeQueueStatus() {
  return {
    active: activeSlots,
    pending: slotWaiters.length,
    maxConcurrent: env.maxConcurrentScrapes
  };
}

async function acquireSlot() {
  if (activeSlots < env.maxConcurrentScrapes) {
    activeSlots += 1;
    return;
  }
  await new Promise((resolve) => slotWaiters.push(resolve));
  // Slot diserahkan langsung oleh releaseSlot(); activeSlots tidak berubah.
}

function releaseSlot() {
  const next = slotWaiters.shift();
  if (next) next();
  else activeSlots = Math.max(0, activeSlots - 1);
}

// ---------------------------------------------------------------------------
// Helper umum
// ---------------------------------------------------------------------------
export function normalizeVideoUrl(input) {
  let raw = String(input ?? '').trim();
  if (!raw) {
    throw new AppError('URL video wajib diisi.', { code: 'INVALID_URL', status: 400 });
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = `https://${raw}`;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError('Format URL tidak valid.', { code: 'INVALID_URL', status: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new AppError('URL harus memakai http atau https.', { code: 'INVALID_URL', status: 400 });
  }
  return parsed.toString();
}

function isFile(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveCookieArgs(explicitCookiesPath, log) {
  const explicit = String(explicitCookiesPath ?? '').trim();
  if (explicit) {
    const resolved = path.isAbsolute(explicit) ? path.normalize(explicit) : path.resolve(env.projectRoot, explicit);
    if (isFile(resolved)) {
      log.info(`Memakai file cookies: ${resolved}`, { cookiesPath: resolved });
      return ['--cookies', resolved];
    }
    log.warn(`File cookies tidak ditemukan (${resolved}); lanjut tanpa cookies.`);
  }
  if (env.ytdlpCookiesPath && isFile(env.ytdlpCookiesPath)) {
    log.info(`Memakai file cookies dari YTDLP_COOKIES_PATH: ${env.ytdlpCookiesPath}`, { cookiesPath: env.ytdlpCookiesPath });
    return ['--cookies', env.ytdlpCookiesPath];
  }
  return [];
}

export function cleanYtDlpError(error) {
  const raw = String(error?.stderr || error?.stdout || error?.message || error || 'unknown');
  const text = raw.replace(ANSI_PATTERN, '').trim();
  const lines = text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  const interesting = lines.find((line) => /error|timed?\s*out|failed|unable|refused|reset/i.test(line)) || lines[0] || 'unknown';
  return interesting.slice(0, 500);
}

export function isRetryableNetworkError(error) {
  if (!error) return false;
  const code = String(error.code ?? '').toUpperCase();
  if (RETRYABLE_CODES.has(code)) return true;
  const text = `${error.stderr || ''}\n${error.stdout || ''}\n${error.message || ''}`;
  return RETRYABLE_PATTERN.test(text);
}

export function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) throw new Error('Output metadata yt-dlp kosong.');
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      try {
        return JSON.parse(line);
      } catch {
        // coba baris berikutnya
      }
    }
    throw new Error('Output metadata yt-dlp bukan JSON yang valid.');
  }
}

function normalizePlatform(info) {
  const extractorRaw = String(info?.extractor_key || info?.extractor || '').trim();
  const key = extractorRaw.toLowerCase();
  const webpage = String(info?.webpage_url || info?.original_url || '').toLowerCase();

  const known = [
    ['youtube', /youtube|youtu\.be/],
    ['tiktok', /tiktok/],
    ['instagram', /instagram/],
    ['facebook', /facebook|fb\.watch/],
    ['twitter', /twitter|(^|\.)x\.com/],
    ['vimeo', /vimeo/],
    ['snackvideo', /snackvideo/],
    ['likee', /likee/],
    ['threads', /threads/]
  ];
  for (const [name, pattern] of known) {
    if (pattern.test(key) || pattern.test(webpage)) return name;
  }
  if (key) return key.replace(/\s+/g, '_');
  try {
    return new URL(webpage).hostname.replace(/^www\./, '') || 'generic';
  } catch {
    return 'generic';
  }
}

function toCount(value) {
  if (value === null || value === undefined || value === '') return 0;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

/**
 * Mengekstrak metadata penting dari info.json mentah yt-dlp.
 */
export function extractVideoMetadata(info = {}, { customTitle = '' } = {}) {
  const originalTitle = String(info.title ?? info.fulltitle ?? '').trim();
  const custom = String(customTitle ?? '').trim();
  const effectiveTitle = custom || originalTitle || `video-${String(info.id ?? '').trim() || 'tanpa-judul'}`;
  const caption = String(info.description ?? info.caption ?? info.short_description ?? '').trim();
  const duration = Number(info.duration);

  return {
    platform: normalizePlatform(info),
    platform_raw: String(info.extractor_key || info.extractor || ''),
    source_video_id: String(info.id ?? '').trim(),
    title: effectiveTitle,
    original_title: originalTitle,
    custom_title: custom || originalTitle,
    caption_src: caption,
    likes: toCount(info.like_count),
    comments: toCount(info.comment_count),
    views: toCount(info.view_count),
    creator: String(info.channel || info.uploader || info.creator || '').trim(),
    duration_seconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 100) / 100 : '',
    upload_date: String(info.upload_date ?? ''),
    webpage_url: String(info.webpage_url || info.original_url || ''),
    thumbnail: String(info.thumbnail ?? '')
  };
}

// ---------------------------------------------------------------------------
// Eksekusi yt-dlp dengan streaming output real-time
// ---------------------------------------------------------------------------
function buildChildEnv() {
  return {
    ...process.env,
    TEMP: env.tempDir,
    TMP: env.tempDir,
    TMPDIR: env.tempDir,
    YTDLP_CACHE_DIR: env.ytdlpCacheDir
  };
}

function runYtDlp(executable, args, { timeoutMs = 0, onLine } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, {
        cwd: env.projectRoot,
        env: buildChildEnv(),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const buffers = { stdout: '', stderr: '' };

    const emitLines = (stream, chunk) => {
      buffers[stream] += chunk;
      const parts = buffers[stream].split(/\r\n|\n|\r/);
      buffers[stream] = parts.pop() || '';
      for (const part of parts) {
        const line = part.replace(ANSI_PATTERN, '').trimEnd();
        if (line) {
          try {
            onLine?.({ stream, line });
          } catch {
            // listener log tidak boleh menghentikan proses
          }
        }
      }
      if (buffers[stream].length > 100_000) buffers[stream] = buffers[stream].slice(-10_000);
    };

    const flushLines = () => {
      for (const stream of ['stdout', 'stderr']) {
        const rest = buffers[stream].replace(ANSI_PATTERN, '').trim();
        buffers[stream] = '';
        if (rest) {
          try {
            onLine?.({ stream, line: rest });
          } catch {
            // abaikan
          }
        }
      }
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // abaikan
        }
        flushLines();
        const error = new Error(`yt-dlp melewati batas waktu ${Math.round(timeoutMs / 1000)} detik (timeout).`);
        error.code = 'ETIMEDOUT';
        error.stdout = stdout;
        error.stderr = stderr;
        finish(reject, error);
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (stdout.length > MAX_BUFFER_BYTES) stdout = stdout.slice(-MAX_BUFFER_BYTES / 2);
      emitLines('stdout', text);
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (stderr.length > MAX_BUFFER_BYTES) stderr = stderr.slice(-MAX_BUFFER_BYTES / 2);
      emitLines('stderr', text);
    });

    child.on('error', (error) => {
      error.stdout = stdout;
      error.stderr = stderr;
      finish(reject, error);
    });

    child.on('close', (code, signal) => {
      flushLines();
      if (code === 0) {
        finish(resolve, { code: 0, stdout, stderr, signal: signal || null });
        return;
      }
      const error = new Error(`yt-dlp gagal (exit ${code ?? 'null'}${signal ? `, sinyal ${signal}` : ''}).`);
      error.code = 'YTDLP_EXIT';
      error.exitCode = code;
      error.signal = signal || null;
      error.stdout = stdout;
      error.stderr = stderr;
      finish(reject, error);
    });
  });
}

// ---------------------------------------------------------------------------
// Progress & file output
// ---------------------------------------------------------------------------
function parseProgressLine(line) {
  const match = /^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*([\d.]+\s*[KMGTP]?i?B))?(?:\s+at\s+([\d.]+\s*[KMGTP]?i?B\/s))?(?:\s+ETA\s+([\d:]+))?/i.exec(line);
  if (!match) return null;
  return {
    percent: Number(match[1]),
    total: match[2] || '',
    speed: match[3] || '',
    eta: match[4] || ''
  };
}

function cleanupPartialFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (/\.(part|ytdl|temp|tmp)$/i.test(entry.name)) {
      try {
        fs.rmSync(path.join(dir, entry.name), { force: true });
      } catch {
        // abaikan
      }
    }
  }
}

function findRawVideoFile(rawDir, stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim().replace(/^"|"$/g, '')).filter(Boolean).reverse();
  for (const line of lines) {
    if (line.startsWith('[') || line.startsWith('{')) continue;
    const candidate = path.isAbsolute(line) ? line : path.resolve(env.projectRoot, line);
    if (isFile(candidate) && !/\.(part|ytdl|temp|tmp|json)$/i.test(candidate)) {
      const relative = path.relative(path.resolve(rawDir), path.resolve(candidate));
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return path.resolve(candidate);
    }
  }

  const files = fs.readdirSync(rawDir, { withFileTypes: true })
    .filter((entry) => entry.isFile()
      && !/\.(part|ytdl|temp|tmp|json)$/i.test(entry.name)
      && !entry.name.startsWith('.'))
    .map((entry) => {
      const fullPath = path.join(rawDir, entry.name);
      return { fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs, isMp4: /\.mp4$/i.test(entry.name) };
    })
    .sort((a, b) => (Number(b.isMp4) - Number(a.isMp4)) || (b.mtimeMs - a.mtimeMs));

  return files[0]?.fullPath || null;
}

export async function withRetry(label, task, { maxRetries, retryDelayMs, log, ctx = {}, onBeforeRetry } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return { value: await task(attempt), attempts: attempt + 1 };
    } catch (error) {
      lastError = error;
      const retryable = isRetryableNetworkError(error);
      if (!retryable || attempt >= maxRetries) break;

      const retryNumber = attempt + 1;
      const waitMs = Math.max(0, retryDelayMs * retryNumber);
      const reason = cleanYtDlpError(error);
      log.warn(`${label} gagal (${reason}); percobaan ulang ${retryNumber}/${maxRetries} dalam ${waitMs} ms.`, {
        eventType: 'scrape.retry',
        stage: label,
        attempt: retryNumber,
        maxRetries,
        waitMs,
        error: reason,
        ...ctx
      });

      try {
        await onBeforeRetry?.(retryNumber, error);
      } catch {
        // abaikan error pembersihan
      }
      if (waitMs > 0) await delay(waitMs);
    }
  }
  throw lastError;
}

function defaultTarget(meta) {
  const sessionKey = getSessionKey(new Date());
  return {
    jobId: crypto.randomUUID(),
    sessionKey,
    sessionFolder: getSessionFolder(sessionKey),
    jobFolder: sanitizeFolderName(meta.custom_title || meta.original_title, {
      fallback: `video-${meta.source_video_id || 'tanpa-id'}`
    })
  };
}

/**
 * Scrape satu URL: metadata -> folder -> unduh video mp4 -> info.json -> hasil metadata.
 * Melempar AppError dengan code yang konsisten untuk pemanggil (scraper/route).
 */
export async function scrapeWithYtDlp({
  url,
  customTitle = '',
  cookiesPath,
  resolveTarget,
  jobId = null
} = {}) {
  const normalizedUrl = normalizeVideoUrl(url);
  const executable = resolveYtDlp();
  if (!executable) {
    throw new AppError('yt-dlp tidak ditemukan di bin\\yt-dlp.exe maupun PATH.', {
      code: 'YTDLP_NOT_FOUND',
      status: 503
    });
  }

  fs.mkdirSync(env.tempDir, { recursive: true });
  fs.mkdirSync(env.ytdlpCacheDir, { recursive: true });
  fs.mkdirSync(env.mediaBaseDir, { recursive: true });

  let ctx = { url: normalizedUrl, jobId: jobId || undefined };
  let currentStage = 'metadata';
  const makeLog = () => {
    const scoped = (level) => (message, meta = {}) => logger[level]('scrape', message, {
      eventType: 'scrape.log',
      ...ctx,
      ...meta
    });
    return { debug: scoped('debug'), info: scoped('info'), warn: scoped('warn'), error: scoped('error') };
  };
  let log = makeLog();

  const cookieArgs = resolveCookieArgs(cookiesPath, log);
  const cleanupArgs = ['--no-playlist', '--no-warnings', '--newline', '--no-color', '--cache-dir', env.ytdlpCacheDir];

  logger.info('scrape', `Memulai scrape: ${normalizedUrl}`, { eventType: 'scrape.started', url: normalizedUrl, ...(jobId ? { jobId } : {}) });

  let scrapeHost = 'video';
  try { scrapeHost = new URL(normalizedUrl).hostname.replace(/^www\./, ''); } catch { /* pakai default */ }
  const scrapeTask = createProgress({
    jobId: jobId || null,
    step: 'scrape',
    label: `Scrape ${scrapeHost}`,
    estimatedMs: 30_000,
    autoTick: false,
    stage: 'queue',
    detail: `Menyiapkan unduhan ${normalizedUrl}`.slice(0, 180)
  });

  const waiting = activeSlots >= env.maxConcurrentScrapes || slotWaiters.length > 0;
  if (waiting) {
    log.info(`Semua slot unduhan terpakai (maks ${env.maxConcurrentScrapes}); masuk antrean...`, {
      eventType: 'scrape.queued',
      queue: getScrapeQueueStatus()
    });
    scrapeTask.update(1, { stage: 'queue', detail: `Menunggu slot unduhan (maks ${env.maxConcurrentScrapes} paralel)...` });
  }
  await acquireSlot();
  scrapeTask.update(3, { stage: 'metadata', detail: 'Mengambil metadata video via yt-dlp...' });

  try {
    // ---------------- 1) Ambil metadata mentah ----------------
    currentStage = 'metadata';
    log.info('Mengambil metadata video via yt-dlp...', { stage: 'metadata' });
    const metadataArgs = [
      ...cleanupArgs,
      '--skip-download',
      '--dump-single-json',
      ...cookieArgs,
      normalizedUrl
    ];
    const metadataRun = await withRetry('Ambil metadata', async () => {
      const result = await runYtDlp(executable, metadataArgs, {
        timeoutMs: env.ytdlpMetadataTimeoutMs,
        onLine: ({ line }) => {
          if (line.startsWith('{')) return; // JSON mentah jangan dibanjirkan ke log
          if (line.length <= 300) log.info(`[metadata] ${line}`, { stage: 'metadata' });
        }
      });
      return parseJsonOutput(result.stdout);
    }, {
      maxRetries: env.ytdlpMaxRetries,
      retryDelayMs: env.ytdlpRetryDelayMs,
      log,
      ctx: { stage: 'metadata' }
    });

    const info = metadataRun.value;
    const meta = extractVideoMetadata(info, { customTitle });
    if (!meta.source_video_id) {
      throw new AppError('Metadata yt-dlp tidak memiliki id video.', { code: 'SCRAPE_METADATA_FAILED', status: 502 });
    }

    // ---------------- 2) Tentukan folder sesi & job ----------------
    let target;
    try {
      target = typeof resolveTarget === 'function'
        ? await resolveTarget({ info, meta })
        : defaultTarget(meta);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(`Gagal menentukan folder job: ${error.message}`, { code: 'SCRAPE_TARGET_FAILED', status: 500 });
    }
    target = { ...(target || {}) };
    if (!target.sessionKey) target.sessionKey = getSessionKey(new Date());
    if (!target.sessionFolder) target.sessionFolder = getSessionFolder(target.sessionKey);
    if (!target.jobFolder) {
      target.jobFolder = sanitizeFolderName(meta.custom_title || meta.original_title, {
        fallback: `video-${meta.source_video_id}`
      });
    }
    if (!target.jobId) target.jobId = crypto.randomUUID();

    ctx = { url: normalizedUrl, jobId: target.jobId };
    log = makeLog();

    const folders = ensureJobFolders({
      mediaBaseDir: target.mediaBaseDir || env.mediaBaseDir,
      sessionFolder: target.sessionFolder,
      jobFolder: target.jobFolder
    });
    const jobFolderRelative = path.relative(env.projectRoot, folders.jobDir).replace(/\\/g, '/');
    log.info(`Folder job siap: ${jobFolderRelative}`, { stage: 'folder', folder: jobFolderRelative });
    scrapeTask.update(14, { stage: 'folder', detail: `Folder siap · mulai unduh video...` });

    // ---------------- 3) Unduh video kualitas terbaik (mp4) ----------------
    currentStage = 'download';
    const ffmpegPath = resolveFfmpeg();
    const downloadArgs = [
      ...cleanupArgs,
      '--progress',
      '--no-quiet',
      '--force-overwrites',
      ...(ffmpegPath ? ['--ffmpeg-location', ffmpegPath] : []),
      '--paths', `temp:${env.tempDir}`,
      '--format', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '--remux-video', 'mp4',
      '--retries', '3',
      '--fragment-retries', '3',
      '--socket-timeout', '30',
      '-o', folders.rawVideoTemplate,
      '--print', 'after_move:filepath',
      ...cookieArgs,
      normalizedUrl
    ];

    let lastProgressAt = 0;
    let lastProgressPercent = -1;

    const downloadRun = await withRetry('Unduh video', async () => {
      cleanupPartialFiles(folders.rawDir);
      lastProgressAt = 0;
      lastProgressPercent = -1;

      const result = await runYtDlp(executable, downloadArgs, {
        timeoutMs: env.ytdlpDownloadTimeoutMs,
        onLine: ({ stream, line }) => {
          const text = String(line || '').trim();
          if (!text) return;

          const progress = parseProgressLine(text);
          if (progress) {
            const now = Date.now();
            const shouldEmit = progress.percent >= 100
              || progress.percent - lastProgressPercent >= 5
              || now - lastProgressAt >= 1500;
            if (shouldEmit) {
              lastProgressAt = now;
              lastProgressPercent = progress.percent;
              const etaSeconds = parseEtaToSeconds(progress.eta);
              const taskPercent = Math.min(92, 14 + (progress.percent * 0.78));
              const detail = `Unduh ${progress.percent}%${progress.total ? ` dari ${progress.total}` : ''}${progress.speed ? ` · ${progress.speed}` : ''}${etaSeconds !== null ? ` · sisa ± ${Math.ceil(etaSeconds)} dtk` : ''}`;
              events.publish('scrape.progress', {
                jobId: target.jobId,
                url: normalizedUrl,
                stage: 'download',
                ...progress,
                etaSeconds,
                taskPercent: Math.round(taskPercent * 10) / 10,
                detail
              });
              scrapeTask.update(taskPercent, {
                stage: 'download',
                detail,
                ...(etaSeconds !== null ? { etaSeconds } : {})
              });
            }
            return;
          }

          if (stream === 'stderr') {
            log.warn(`[yt-dlp] ${text.slice(0, 500)}`, { stage: 'download' });
          } else {
            log.info(`[yt-dlp] ${text.slice(0, 500)}`, { stage: 'download' });
          }
        }
      });

      const found = findRawVideoFile(folders.rawDir, result.stdout);
      if (!found) {
        const error = new Error('yt-dlp selesai tetapi file video mentah tidak ditemukan di folder raw.');
        error.code = 'SCRAPE_OUTPUT_MISSING';
        throw error;
      }
      return found;
    }, {
      maxRetries: env.ytdlpMaxRetries,
      retryDelayMs: env.ytdlpRetryDelayMs,
      log,
      ctx: { stage: 'download' },
      onBeforeRetry: () => cleanupPartialFiles(folders.rawDir)
    });

    const rawFile = downloadRun.value;
    if (!/\.mp4$/i.test(rawFile)) {
      log.warn(`File mentah bukan berekstensi .mp4: ${path.basename(rawFile)}`, { stage: 'download' });
    }

    // ---------------- 4) Simpan info.json mentah + metadata terstruktur ----------------
    scrapeTask.update(95, { stage: 'finalize', detail: 'Menyimpan info.json & metadata video...' });
    fs.writeFileSync(folders.infoJsonPath, JSON.stringify(info, null, 2), 'utf8');

    const scrapedAt = new Date().toISOString();
    const metadataDoc = {
      scraped_at: scrapedAt,
      requested_url: normalizedUrl,
      source: {
        id: meta.source_video_id,
        url: meta.webpage_url || normalizedUrl,
        extractor: info.extractor_key || info.extractor || null,
        platform: meta.platform
      },
      extracted: meta,
      attempts: { metadata: metadataRun.attempts, download: downloadRun.attempts },
      info
    };
    fs.writeFileSync(folders.metadataPath, JSON.stringify(metadataDoc, null, 2), 'utf8');

    const pathsRecord = buildPathRecord(env.projectRoot, rawFile);
    log.info(`Unduhan selesai: ${path.basename(rawFile)} (${pathsRecord.relative_path})`, {
      stage: 'done',
      relative_path: pathsRecord.relative_path,
      local_path: pathsRecord.local_path,
      attemptsMetadata: metadataRun.attempts,
      attemptsDownload: downloadRun.attempts
    });
    scrapeTask.complete(`Unduhan selesai: ${path.basename(rawFile)} (${pathsRecord.relative_path})`);

    return {
      jobId: target.jobId,
      target,
      folders,
      rawFile,
      ...pathsRecord,
      infoJsonPath: folders.infoJsonPath,
      metadataPath: folders.metadataPath,
      rawInfo: info,
      meta,
      scrapedAt,
      attempts: { metadata: metadataRun.attempts, download: downloadRun.attempts }
    };
  } catch (error) {
    scrapeTask.fail(error);
    const reason = cleanYtDlpError(error);
    if (error instanceof AppError) {
      log.error(`Scrape gagal: ${error.message}`, { error: error.code || 'APP_ERROR' });
      throw error;
    }

    const stage = currentStage === 'metadata' ? 'metadata' : 'download';
    const retryable = isRetryableNetworkError(error);
    let appError;
    if (error?.code === 'SCRAPE_OUTPUT_MISSING') {
      appError = new AppError('yt-dlp selesai tetapi file video mentah tidak ditemukan di folder raw.', {
        code: 'SCRAPE_OUTPUT_MISSING',
        status: 502
      });
    } else if (retryable) {
      appError = new AppError(`yt-dlp gagal (timeout/jaringan) setelah maksimal ${env.ytdlpMaxRetries} kali retry: ${reason}`, {
        code: 'SCRAPE_NETWORK_FAILED',
        status: 502,
        details: { retries: env.ytdlpMaxRetries, stage }
      });
    } else {
      appError = new AppError(`${stage === 'metadata' ? 'yt-dlp gagal mengambil metadata' : 'yt-dlp gagal mengunduh video'}: ${reason}`, {
        code: stage === 'metadata' ? 'SCRAPE_METADATA_FAILED' : 'SCRAPE_DOWNLOAD_FAILED',
        status: 502,
        details: { exitCode: error?.exitCode ?? null, retryable, stage }
      });
    }
    log.error(`Scrape gagal: ${appError.message}`, { code: appError.code });
    throw appError;
  } finally {
    releaseSlot();
  }
}

export { appendUniqueSuffix };
