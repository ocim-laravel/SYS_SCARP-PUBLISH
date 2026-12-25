import { Router } from 'express';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { scrapeVideo } from '../services/scraper.js';

const router = Router();

function parseRequest(body) {
  const payload = body && typeof body === 'object' ? body : {};
  const customTitle = typeof payload.customTitle === 'string' ? payload.customTitle.trim() : '';
  const cookiesPath = typeof payload.cookiesPath === 'string' ? payload.cookiesPath.trim() : undefined;

  if (Array.isArray(payload.urls)) {
    const urls = payload.urls
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
    if (!urls.length) {
      throw new AppError('"urls" harus berupa array berisi minimal 1 URL video.', { code: 'INVALID_URLS', status: 400 });
    }
    return { urls, batch: true, customTitle, cookiesPath };
  }

  if (typeof payload.url === 'string' && payload.url.trim()) {
    return { urls: [payload.url.trim()], batch: false, customTitle, cookiesPath };
  }

  throw new AppError('Body harus berisi "urls" (array URL) atau "url" (string).', { code: 'INVALID_URL', status: 400 });
}

/**
 * POST /api/scrape
 * Body: { urls: [...], customTitle?: string, cookiesPath?: string }
 * Kompatibel juga dengan body lama { url, cookiesPath? } (respons tunggal).
 *
 * Maksimal 2 unduhan paralel (MAX_CONCURRENT_SCRAPES=2) ditegakkan oleh antrean global di services/ytdlp.js.
 */
router.post('/scrape', async (req, res) => {
  const { urls, batch, customTitle, cookiesPath } = parseRequest(req.body);

  if (!batch) {
    const result = await scrapeVideo({ url: urls[0], customTitle, cookiesPath });
    return res.status(201).json(result);
  }

  logger.info('api', `Permintaan scrape batch: ${urls.length} URL (maks ${env.maxConcurrentScrapes} unduhan paralel).`, {
    eventType: 'scrape.request',
    total: urls.length,
    maxConcurrent: env.maxConcurrentScrapes,
    ...(customTitle ? { customTitle } : {})
  });

  const results = await Promise.all(urls.map(async (url) => {
    try {
      const result = await scrapeVideo({ url, customTitle, cookiesPath });
      return { ok: true, url, ...result };
    } catch (error) {
      const failure = {
        code: error?.code || 'SCRAPE_FAILED',
        message: error?.message || String(error)
      };
      logger.error('scrape', `URL gagal diproses: ${url} — ${failure.message}`, {
        eventType: 'scrape.log',
        url,
        code: failure.code
      });
      return { ok: false, url, error: failure };
    }
  }));

  const succeeded = results.filter((item) => item.ok);
  const failed = results.filter((item) => !item.ok);
  const jobs = succeeded.map((item) => item.job);
  const warnings = [...new Set(succeeded.flatMap((item) => item.warnings || []))];
  const firstSheets = succeeded[0]?.sheets || null;

  const payload = {
    ok: failed.length === 0,
    total: urls.length,
    succeeded: succeeded.length,
    failed: failed.length,
    maxConcurrent: env.maxConcurrentScrapes,
    results,
    jobs,
    job: jobs[0] || null,
    sheets: firstSheets,
    documentation: succeeded[0]?.documentation || null,
    warnings
  };

  if (!succeeded.length) {
    return res.status(502).json({
      error: {
        code: failed[0]?.error?.code || 'SCRAPE_FAILED',
        message: failed.length === 1
          ? failed[0].error.message
          : `Semua ${urls.length} URL gagal diproses. ${failed[0]?.error?.message || ''}`.trim()
      },
      ...payload
    });
  }

  return res.status(201).json(payload);
});

export default router;
