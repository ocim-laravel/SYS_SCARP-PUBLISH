import { Router } from 'express';
import systemRoutes from './system.js';
import eventRoutes from './events.js';
import jobRoutes from './jobs.js';
import mediaRoutes from './media.js';
import scrapeRoutes from './scrape.js';
import produceRoutes from './produce.js';
import settingsRoutes from './settings.js';

const router = Router();

router.use(systemRoutes);
router.use(eventRoutes);
router.use(jobRoutes);
router.use(mediaRoutes);
router.use(scrapeRoutes);
router.use(produceRoutes);
router.use(settingsRoutes);

// Modul 3 (Publish & Scheduler) didaftarkan eksplisit dari src/index.js
// lewat createApp({ extraRouters: [publishRoutes] }).

export default router;
