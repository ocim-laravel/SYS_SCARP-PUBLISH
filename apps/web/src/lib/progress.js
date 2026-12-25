/**
 * Helper progres & ETA untuk UI (dipakai bersama event SSE `task.progress`).
 */

export function formatEta(seconds) {
  if (seconds === null || seconds === undefined || seconds === '') return 'menghitung...';
  const num = Number(seconds);
  if (!Number.isFinite(num)) return 'menghitung...';
  const total = Math.max(0, Math.ceil(num));
  if (total < 1) return '< 1 dtk';
  if (total < 60) return `± ${total} dtk`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return rest ? `± ${minutes} mnt ${rest} dtk` : `± ${minutes} mnt`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `± ${hours} jam ${restMinutes} mnt` : `± ${hours} jam`;
}

export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total} dtk`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes} mnt ${seconds} dtk`;
}

export function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(100, Math.max(0, num));
}

/**
 * Ambil event task.progress terbaru per taskId.
 */
export function latestTasksFromEvents(events) {
  const map = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'task.progress' || !event.taskId) continue;
    map.set(event.taskId, event);
  }
  return [...map.values()];
}

/**
 * Daftar task yang masih berjalan (status running & event belum basi).
 */
export function activeTasks(events, { jobId, steps, now = Date.now(), staleMs = 60_000 } = {}) {
  const stepSet = Array.isArray(steps) && steps.length ? new Set(steps) : null;
  return latestTasksFromEvents(events)
    .filter((task) => {
      if (task.status !== 'running') return false;
      if (jobId !== undefined && jobId !== null && task.jobId !== jobId) return false;
      if (stepSet && !stepSet.has(task.step)) return false;
      const at = Date.parse(task.at || task.startedAt || '');
      if (Number.isFinite(at) && now - at > staleMs) return false;
      return true;
    })
    .sort((a, b) => Date.parse(a.startedAt || a.at || 0) - Date.parse(b.startedAt || b.at || 0));
}
