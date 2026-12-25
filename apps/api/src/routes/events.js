import { Router } from 'express';
import { events } from '../services/events.js';

const router = Router();

/**
 * GET /api/events - Server-Sent Events.
 * - event: hello  -> payload awal + event terbaru
 * - event: suite  -> semua event suite (job, scrape, produksi, publish, sheets)
 * - event: log    -> khusus log real-time yt-dlp / logger (scrape.log, scrape.progress, scrape.retry)
 */
router.get('/events', (req, res) => {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  res.write(`event: hello\ndata: ${JSON.stringify({
    at: new Date().toISOString(),
    recent: events.getRecent(25)
  })}\n\n`);

  const onEvent = (event) => {
    if (res.writableEnded) return;
    res.write(`event: suite\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.type === 'scrape.log' || event.type === 'scrape.progress' || event.type === 'scrape.retry' || event.type === 'log') {
      res.write(`event: log\ndata: ${JSON.stringify(event)}\n\n`);
    }
  };
  events.on('event', onEvent);

  const heartbeat = setInterval(() => {
    if (res.writableEnded) return;
    res.write(': heartbeat\n\n');
  }, 15_000);
  heartbeat.unref?.();

  req.on('close', () => {
    clearInterval(heartbeat);
    events.off('event', onEvent);
  });
});

export default router;
