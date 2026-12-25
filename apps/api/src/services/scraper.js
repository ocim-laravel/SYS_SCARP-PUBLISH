import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { formatSessionKey, sessionFolderFromKey } from '../utils/paths.js';
import { appendUniqueSuffix, sanitizeFolderName } from '../utils/pathSanitizer.js';
import { events } from './events.js';
import { newJobId, stateStore } from './stateStore.js';
import * as sheets from './sheets.js';
import { normalizeVideoUrl, scrapeWithYtDlp } from './ytdlp.js';

/**
 * Modul 1 (orkestrasi): tentukan folder job unik, jalankan layanan yt-dlp lokal,
 * simpan job ke queue.db.json, lalu dokumentasikan ke Google Sheets / fallback lokal.
 */

function resolveSessionAndFolder({ meta, sourceVideoId, existingJob }) {
  const sessionKey = existingJob?.session_key || formatSessionKey(new Date());
  const sessionFolder = existingJob?.session_folder || sessionFolderFromKey(sessionKey);

  let jobFolder = existingJob?.job_folder || sanitizeFolderName(
    meta.custom_title || meta.original_title || meta.title || sourceVideoId,
    { fallback: `video-${sanitizeFolderName(sourceVideoId, { maxLength: 24 })}` }
  );

  if (!existingJob) {
    const jobs = stateStore.listJobs();
    const folderKey = jobFolder.toLowerCase();
    const occupiedByJob = jobs.some((job) => (
      job.source_video_id !== sourceVideoId
      && String(job.session_folder).toLowerCase() === sessionFolder.toLowerCase()
      && String(job.job_folder).toLowerCase() === folderKey
    ));
    const occupiedByDisk = fs.existsSync(path.join(env.mediaBaseDir, sessionFolder, jobFolder));

    if (occupiedByJob || occupiedByDisk) {
      jobFolder = appendUniqueSuffix(jobFolder, sourceVideoId, 60);
    }
  }

  return { sessionKey, sessionFolder, jobFolder };
}

function buildNotes(meta, result) {
  const parts = [];
  if (meta.custom_title && meta.original_title && meta.custom_title !== meta.original_title) {
    parts.push(`judul asli: ${meta.original_title}`);
  }
  if (meta.creator) parts.push(`kreator: ${meta.creator}`);
  if (meta.duration_seconds !== '' && meta.duration_seconds !== undefined) {
    parts.push(`durasi: ${meta.duration_seconds} dtk`);
  }
  parts.push(`file: raw/${path.basename(result.rawFile)}`);
  parts.push(`retry: metadata ${result.attempts.metadata}x, unduh ${result.attempts.download}x`);
  return parts.join(' | ').replace(/[\r\n]+/g, ' ').slice(0, 900);
}

/**
 * Scrape satu URL video -> DOWNLOADED.
 * Mengembalikan { job, sheets, documentation, warnings } (kompatibel UI & Modul 2/3).
 */
export async function scrapeVideo({ url, customTitle = '', cookiesPath } = {}) {
  let normalizedUrl = '';
  try {
    normalizedUrl = normalizeVideoUrl(url);
    const result = await scrapeWithYtDlp({
      url: normalizedUrl,
      customTitle,
      cookiesPath,
      resolveTarget: ({ meta }) => {
        const existingJob = stateStore.findBySourceId(meta.source_video_id);
        const target = resolveSessionAndFolder({ meta, sourceVideoId: meta.source_video_id, existingJob });
        return {
          jobId: existingJob?.id || newJobId(),
          existingJob,
          ...target
        };
      }
    });

    const { meta, target, folders, rawFile } = result;
    const existingJob = target.existingJob || null;
    const now = new Date().toISOString();

    const job = {
      id: target.jobId,
      source_url: meta.webpage_url || normalizedUrl,
      source_platform: meta.platform,
      source_video_id: meta.source_video_id,
      title: meta.title,
      original_title: meta.original_title,
      custom_title: meta.custom_title,
      caption_src: meta.caption_src,
      likes: meta.likes,
      comments: meta.comments,
      views: meta.views,
      creator: meta.creator,
      duration_seconds: meta.duration_seconds,
      downloaded_at: now,
      session_key: target.sessionKey,
      session_folder: target.sessionFolder,
      job_folder: target.jobFolder,
      metadata_path: result.metadataPath,
      info_json_path: result.infoJsonPath,
      relative_path: result.relative_path,
      local_path: result.local_path,
      final_video_path: '',
      status: 'DOWNLOADED',
      notes: buildNotes(meta, result),
      attempts: result.attempts,
      publish_attempts: existingJob?.publish_attempts || 0,
      last_error: '',
      created_at: existingJob?.created_at || now,
      updated_at: now
    };

    const saved = stateStore.upsertJob(job);

    // 1) Dokumentasi Modul 1 (15 kolom; fallback otomatis ke data/state/sheets_fallback.json).
    const documentation = await sheets.documentScrape(saved);

    // 2) Sinkronisasi antrean suite (30 kolom ContentQueue) bila Sheets terkonfigurasi,
    //    agar Modul 2 & 3 tetap membaca job yang sama.
    const config = sheets.isConfigured();
    let queueSync;
    const warnings = [];

    if (config.configured) {
      try {
        queueSync = await sheets.syncJob(saved);
      } catch (error) {
        queueSync = { synced: false, error: error.message };
        events.publish('sheets.error', { scope: 'scrape', jobId: saved.id, message: error.message });
      }
      if (!queueSync.synced) {
        warnings.push(queueSync.error || queueSync.reason || 'Antrean Google Sheets belum tersinkron.');
      }
    } else {
      queueSync = { synced: false, reason: config.reason };
    }

    if (!documentation.synced) {
      warnings.push(documentation.reason || 'Dokumentasi disimpan di fallback lokal.');
    }

    const uniqueWarnings = [...new Set(warnings.filter(Boolean))];
    const sheetsResult = queueSync.synced ? queueSync : documentation;

    events.publish('scrape.completed', { jobId: saved.id, url: saved.source_url, title: saved.title });
    return {
      job: saved,
      sheets: sheetsResult,
      documentation,
      queueSync,
      warnings: uniqueWarnings
    };
  } catch (error) {
    events.publish('scrape.failed', {
      url: normalizedUrl || String(url ?? ''),
      message: error?.message || String(error),
      code: error?.code || 'SCRAPE_FAILED'
    });
    throw error;
  }
}
