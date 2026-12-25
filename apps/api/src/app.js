import express from 'express';
import cors from 'cors';
import apiRouter from './routes/index.js';
import { AppError } from './utils/errors.js';

export function createApp({ extraRouters = [] } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', apiRouter);
  // Router tambahan (mis. Modul 3 / publish) dipasang sebelum handler 404.
  for (const router of Array.isArray(extraRouters) ? extraRouters : []) {
    app.use('/api', router);
  }

  app.use('/api', (req, res) => {
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Endpoint API tidak ditemukan: ${req.method} ${req.originalUrl}` }
    });
  });

  app.use((req, res) => {
    res.status(404).json({
      error: { code: 'NOT_FOUND', message: `Route tidak ditemukan: ${req.method} ${req.originalUrl}` }
    });
  });

  // Error handler Express (4 argumen)
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);

    const isBodyParseError = error?.type === 'entity.parse.failed';
    const appError = error instanceof AppError ? error : null;
    const status = appError?.status || (isBodyParseError ? 400 : 500);
    const code = appError?.code || (isBodyParseError ? 'INVALID_JSON' : 'INTERNAL_ERROR');
    const message = isBodyParseError
      ? 'Body JSON tidak valid.'
      : (appError?.message || error?.message || 'Terjadi kesalahan internal.');

    if (status >= 500) {
      console.error(`[api:error] ${req.method} ${req.originalUrl} -> ${status} ${code}: ${message}`);
    }

    res.status(status).json({
      error: {
        code,
        message,
        ...(appError?.details !== undefined ? { details: appError.details } : {})
      }
    });
  });

  return app;
}
