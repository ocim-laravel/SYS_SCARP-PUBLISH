import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { clampPercent, formatElapsed, formatEta, latestTasksFromEvents } from '../lib/progress.js';

/**
 * Bar progres dengan persentase + estimasi waktu selesai (ETA).
 */
export function ProgressMeter({
  percent = 0,
  label = 'Memproses...',
  detail = '',
  etaSeconds = null,
  elapsedMs = 0,
  status = 'running',
  compact = false
}) {
  const value = status === 'completed' ? 100 : clampPercent(percent);
  const rounded = Math.round(value);
  const etaText = status === 'completed'
    ? 'selesai'
    : status === 'failed'
      ? 'gagal'
      : `sisa ${formatEta(etaSeconds)}`;

  return (
    <div className={`progress-card ${compact ? 'compact' : ''} status-${status}`}>
      <div className="progress-top">
        <span className="progress-label">
          <Icon name={status === 'completed' ? 'check' : status === 'failed' ? 'alert' : 'loader'} size={14} className={status === 'running' ? 'spin' : ''} />
          <strong>{label}</strong>
        </span>
        <span className="progress-percent">{rounded}%</span>
      </div>
      <div className="progress-track" role="progressbar" aria-valuenow={rounded} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <span className="progress-fill" style={{ width: `${value}%` }} />
      </div>
      <div className="progress-meta">
        <span className="progress-detail">{detail || (status === 'running' ? 'Sedang diproses...' : '')}</span>
        <span className="progress-eta">
          {status === 'running' && elapsedMs > 0 ? `${formatElapsed(elapsedMs)} · ` : ''}{etaText}
        </span>
      </div>
    </div>
  );
}

/**
 * Daftar task aktif dari event SSE.
 */
export function ActiveTaskList({ tasks = [], emptyText = 'Tidak ada proses aktif.' }) {
  if (!tasks.length) {
    return <p className="hint"><Icon name="info" size={13} /> {emptyText}</p>;
  }
  return (
    <div className="progress-list">
      {tasks.map((task) => (
        <ProgressMeter
          key={task.taskId}
          percent={task.percent}
          label={task.label || task.step || 'Pemrosesan'}
          detail={task.detail || ''}
          etaSeconds={task.etaSeconds}
          elapsedMs={task.elapsedMs}
          status={task.status}
        />
      ))}
    </div>
  );
}

/**
 * Bar progres lokal (fallback saat backend belum mengirim task.progress):
 * persentase & ETA dihitung dari perkiraan durasi operasi.
 */
export function SelfProgress({ label = 'Memproses...', detail = '', estimatedMs = 8000 }) {
  const startedRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);

  const elapsedMs = Math.max(0, now - startedRef.current);
  const estimate = Math.max(500, Number(estimatedMs) || 8000);
  const percent = Math.min(95, (elapsedMs / estimate) * 92);
  const etaSeconds = Math.max(0, (estimate - elapsedMs) / 1000);

  return (
    <ProgressMeter
      percent={percent}
      label={label}
      detail={detail}
      etaSeconds={etaSeconds}
      elapsedMs={elapsedMs}
      status="running"
    />
  );
}

/**
 * Panel progres global: menampilkan semua task.progress yang sedang berjalan
 * di seluruh modul (scrape, Gemini, ElevenLabs, FFmpeg, Sheets).
 */
export function GlobalProgressPanel({ events = [] }) {
  const tasks = useMemo(() => {
    const now = Date.now();
    return latestTasksFromEvents(events).filter((task) => {
      if (task.status !== 'running') return false;
      const at = Date.parse(task.at || task.startedAt || '');
      return !Number.isFinite(at) || now - at <= 60_000;
    });
  }, [events]);

  if (!tasks.length) return null;

  return (
    <section className="panel global-progress-panel" aria-label="Progres pemrosesan aktif">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Progres Real-Time</p>
          <h3>{tasks.length} proses sedang berjalan</h3>
        </div>
        <span className="count-chip">persentase + estimasi selesai</span>
      </div>
      <ActiveTaskList tasks={tasks} />
    </section>
  );
}
