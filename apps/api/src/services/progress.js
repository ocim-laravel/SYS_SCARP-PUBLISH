import { events } from './events.js';

/**
 * Progres terpadu untuk SEMUA pemrosesan (scrape, metadata, naskah, voiceover,
 * caption, render, upload B-roll, sinkron Sheets).
 *
 * Setiap task mempublikasikan event SSE `task.progress`:
 *   { taskId, jobId, step, label, stage, detail, percent, etaSeconds, etaAt,
 *     elapsedMs, status: 'running' | 'completed' | 'failed', startedAt }
 *
 * Untuk proses yang durasinya bisa diestimasi (Gemini, ElevenLabs), heartbeat
 * menggerakkan persentase dan ETA secara halus sampai selesai. Untuk proses
 * yang punya progres nyata (yt-dlp, FFmpeg), pemanggil cukup memanggil
 * update(percent, { etaSeconds, detail }).
 */

function clampPercent(value, min = 0, max = 100) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

function toIsoAfter(seconds) {
  if (seconds === null || seconds === undefined) return null;
  return new Date(Date.now() + Math.max(0, Number(seconds) || 0) * 1000).toISOString();
}

export function parseEtaToSeconds(eta) {
  if (eta === null || eta === undefined || eta === '') return null;
  const raw = String(eta).trim();
  if (!raw || raw.toUpperCase() === 'UNKNOWN' || raw.toUpperCase() === 'NA') return null;
  const parts = raw.split(':').map((part) => Number(part));
  if (!parts.length || parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 1) return parts[0];
  return null;
}

export function estimateEtaSeconds(percent, elapsedMs, estimatedMs, startPercent = 0) {
  const p = clampPercent(percent);
  if (p >= 100) return 0;
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const estimate = Math.max(500, Number(estimatedMs) || 8000);
  if (elapsed <= estimate) return Math.max(0, (estimate - elapsed) / 1000);
  const gained = Math.max(p - clampPercent(startPercent), 1);
  return Math.max(1, (elapsed * (100 - p)) / (gained * 1000));
}

export function createProgress({
  jobId = null,
  step = 'task',
  label = 'Pemrosesan',
  estimatedMs = 8000,
  startPercent = 0,
  capPercent = 92,
  autoTick = true,
  tickMs = 900,
  stage = 'start',
  detail = ''
} = {}) {
  const estimate = Math.max(500, Number(estimatedMs) || 8000);
  const safeStart = clampPercent(startPercent, 0, 99);
  const safeCap = clampPercent(capPercent, safeStart, 99);
  const taskId = `${step}:${jobId || 'global'}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();

  let percent = safeStart;
  let currentStage = stage;
  let currentDetail = detail;
  let status = 'running';
  let timer = null;
  let lastEvent = null;

  function publish(next = {}) {
    if (status === 'completed' || status === 'failed') return lastEvent;
    if (next.status) status = next.status;
    if (next.stage !== undefined) currentStage = next.stage;
    if (next.detail !== undefined) currentDetail = next.detail;

    const elapsedMs = Date.now() - startedAt;
    if (next.percent !== undefined) percent = Math.max(percent, clampPercent(next.percent));
    if (status === 'completed') percent = 100;

    let etaSeconds;
    if (status === 'completed') etaSeconds = 0;
    else if (status === 'failed') etaSeconds = null;
    else if (next.etaSeconds === null) etaSeconds = null;
    else if (next.etaSeconds !== undefined && Number.isFinite(Number(next.etaSeconds))) {
      etaSeconds = Math.max(0, Number(next.etaSeconds));
    } else {
      etaSeconds = estimateEtaSeconds(percent, elapsedMs, estimate, safeStart);
    }

    const event = events.publish('task.progress', {
      taskId,
      jobId: jobId || null,
      step,
      label,
      stage: currentStage,
      detail: currentDetail,
      percent: round1(percent),
      etaSeconds: etaSeconds === null ? null : round1(etaSeconds),
      etaAt: toIsoAfter(etaSeconds),
      elapsedMs,
      estimatedMs: estimate,
      status,
      startedAt: startedAtIso
    });
    lastEvent = event;
    return event;
  }

  function tick() {
    if (status !== 'running') return;
    const elapsedMs = Date.now() - startedAt;
    let nextPercent;
    if (elapsedMs <= estimate) {
      nextPercent = safeStart + (safeCap - safeStart) * (elapsedMs / estimate);
    } else {
      const creep = 1 - Math.exp(-(elapsedMs - estimate) / Math.max(estimate * 0.7, 1000));
      nextPercent = safeCap + Math.max(0, 96 - safeCap) * creep;
    }
    publish({ percent: nextPercent });
  }

  if (autoTick) {
    const interval = Math.max(250, Number(tickMs) || 900);
    timer = setInterval(tick, interval);
    timer.unref?.();
  }

  publish({ percent: safeStart });

  return {
    taskId,
    label,
    get percent() { return percent; },
    get status() { return status; },
    get lastEvent() { return lastEvent; },
    update(nextPercent, extra = {}) {
      return publish({ ...extra, percent: nextPercent });
    },
    stage(nextStage, nextPercentOrExtra, extra = {}) {
      if (typeof nextPercentOrExtra === 'number') {
        return publish({ ...extra, stage: nextStage, percent: nextPercentOrExtra });
      }
      return publish({ ...(nextPercentOrExtra || {}), stage: nextStage });
    },
    complete(nextDetail) {
      if (status === 'completed' || status === 'failed') return lastEvent;
      if (timer) clearInterval(timer);
      timer = null;
      if (nextDetail !== undefined) currentDetail = String(nextDetail);
      return publish({ status: 'completed', percent: 100, etaSeconds: 0 });
    },
    fail(error, nextDetail) {
      if (status === 'completed' || status === 'failed') return lastEvent;
      if (timer) clearInterval(timer);
      timer = null;
      const message = nextDetail !== undefined
        ? String(nextDetail)
        : String(error?.message || error || 'Pemrosesan gagal').slice(0, 300);
      currentDetail = message;
      return publish({ status: 'failed', etaSeconds: null, detail: message });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    }
  };
}

export const progress = { createProgress, estimateEtaSeconds, parseEtaToSeconds };
export default progress;
