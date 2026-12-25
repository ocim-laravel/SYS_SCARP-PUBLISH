import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { AppError } from '../utils/errors.js';
import { ensureDir } from '../utils/paths.js';
import { events } from './events.js';

const stateDir = env.stateDir;
// Database antrean lokal Modul 1. jobs.json tetap ditulis sebagai mirror kompatibilitas.
const jobsFile = path.join(stateDir, 'queue.db.json');
const legacyJobsFile = path.join(stateDir, 'jobs.json');

let cache = null;

function parseStoreFile(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  return {
    version: 1,
    jobs: Array.isArray(parsed?.jobs) ? parsed.jobs : []
  };
}

function backupCorrupt(file) {
  const backupFile = `${file}.corrupt-${Date.now()}.bak`;
  try {
    fs.copyFileSync(file, backupFile);
  } catch {
    // abaikan
  }
  return backupFile;
}

function load() {
  if (cache) return cache;

  ensureDir(stateDir);
  if (fs.existsSync(jobsFile)) {
    try {
      cache = parseStoreFile(jobsFile);
    } catch (error) {
      const backupFile = backupCorrupt(jobsFile);
      console.warn(`[state] queue.db.json rusak (${error.message}); backup ke ${backupFile}; mulai dari state kosong.`);
      cache = { version: 1, jobs: [] };
    }
    return cache;
  }

  // Migrasi sekali dari jobs.json fase sebelumnya bila queue.db.json belum ada.
  if (fs.existsSync(legacyJobsFile)) {
    try {
      cache = parseStoreFile(legacyJobsFile);
      return cache;
    } catch (error) {
      const backupFile = backupCorrupt(legacyJobsFile);
      console.warn(`[state] jobs.json lama rusak (${error.message}); backup ke ${backupFile}; mulai dari state kosong.`);
    }
  }

  cache = { version: 1, jobs: [] };
  return cache;
}

function writeAtomic(file, content) {
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  fs.renameSync(tmpFile, file);
}

function persist() {
  ensureDir(stateDir);
  const content = JSON.stringify(cache, null, 2);
  writeAtomic(jobsFile, content);
  try {
    // Mirror kompatibilitas untuk pembaca lama / test yang mengharapkan jobs.json.
    writeAtomic(legacyJobsFile, content);
  } catch (error) {
    console.warn(`[state] Gagal menulis mirror jobs.json: ${error.message}`);
  }
}

function cloneJob(job) {
  return job ? { ...job } : null;
}

function sortJobs(jobs) {
  return [...jobs].sort((a, b) => {
    const left = Date.parse(b.updated_at || b.created_at || 0) || 0;
    const right = Date.parse(a.updated_at || a.created_at || 0) || 0;
    return left - right;
  });
}

export function newJobId() {
  return crypto.randomUUID();
}

export const stateStore = {
  get files() {
    return { queue: jobsFile, legacy: legacyJobsFile };
  },

  listJobs() {
    return sortJobs(load().jobs).map(cloneJob);
  },

  getJob(id) {
    return cloneJob(load().jobs.find((job) => job.id === id));
  },

  findBySourceId(sourceVideoId) {
    if (!sourceVideoId) return null;
    return cloneJob(load().jobs.find((job) => String(job.source_video_id) === String(sourceVideoId)));
  },

  findById(id) {
    return cloneJob(load().jobs.find((job) => job.id === id));
  },

  upsertJob(job) {
    if (!job || !job.id) {
      throw new AppError('Job tidak memiliki id.', { code: 'INVALID_JOB', status: 500 });
    }

    const store = load();
    const now = new Date().toISOString();
    const index = store.jobs.findIndex((item) => item.id === job.id);
    const existing = index >= 0 ? store.jobs[index] : null;
    const next = {
      ...existing,
      ...job,
      id: job.id,
      created_at: existing?.created_at || job.created_at || now,
      updated_at: job.updated_at || now
    };

    if (index >= 0) store.jobs[index] = next;
    else store.jobs.push(next);

    persist();
    events.publish(index >= 0 ? 'job.updated' : 'job.created', { job: cloneJob(next) });
    return cloneJob(next);
  },

  updateJob(id, patch) {
    const store = load();
    const index = store.jobs.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new AppError(`Job tidak ditemukan: ${id}`, { code: 'JOB_NOT_FOUND', status: 404 });
    }
    const next = {
      ...store.jobs[index],
      ...patch,
      id,
      created_at: store.jobs[index].created_at,
      updated_at: new Date().toISOString()
    };
    store.jobs[index] = next;
    persist();
    events.publish('job.updated', { job: cloneJob(next) });
    return cloneJob(next);
  }
};
