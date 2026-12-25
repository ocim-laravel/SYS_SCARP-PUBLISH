import { formatEta } from './progress.js';

export const FALLBACK_PLATFORMS = [
  { id: 'tiktok_affiliate', label: 'TikTok Affiliate' },
  { id: 'ig_reels', label: 'IG Reels' },
  { id: 'youtube_shorts', label: 'YouTube Shorts' },
  { id: 'fb_pro', label: 'FB Pro' }
];

export function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

export function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).format(date);
}

export function formatDuration(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total <= 0) return '—';
  const rounded = Math.round(total);
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1024 ** 4) return `${(value / 1024 ** 4).toFixed(2)} TB`;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

export function formatCompact(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '—';
  return new Intl.NumberFormat('id-ID', { notation: 'compact', maximumFractionDigits: 1 }).format(number);
}

export function formatRelative(value) {
  if (!value) return '—';
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return String(value);
  const diffSeconds = Math.round((time - Date.now()) / 1000);
  const abs = Math.abs(diffSeconds);
  const rtf = new Intl.RelativeTimeFormat('id-ID', { numeric: 'auto' });
  if (abs < 60) return rtf.format(diffSeconds, 'second');
  if (abs < 3600) return rtf.format(Math.round(diffSeconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diffSeconds / 3600), 'hour');
  return rtf.format(Math.round(diffSeconds / 86400), 'day');
}

export function statusMeta(status) {
  const map = {
    DOWNLOADED: { label: 'Downloaded', tone: 'blue' },
    SCRIPT_READY: { label: 'Metadata siap', tone: 'violet' },
    EDITED: { label: 'Siap publish', tone: 'amber' },
    SCHEDULED: { label: 'Terjadwal', tone: 'violet' },
    PUBLISHING: { label: 'Mengunggah', tone: 'blue' },
    POSTED: { label: 'Posted', tone: 'green' },
    PUBLISHED: { label: 'Terbit', tone: 'green' },
    FAILED: { label: 'Gagal', tone: 'red' }
  };
  return map[String(status || '').toUpperCase()] || { label: status || 'Baru', tone: 'neutral' };
}

export function toLocalDateTimeInput(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function basename(filePath) {
  if (!filePath) return '—';
  const parts = String(filePath).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || String(filePath);
}

export function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

export function estimateSecondsFromWords(words) {
  const count = Number(words) || 0;
  if (count <= 0) return 0;
  return Math.round(count / 2.5);
}

export function platformLabel(id, catalog = FALLBACK_PLATFORMS) {
  const found = (catalog || []).find((item) => item.id === id);
  return found?.label || String(id || '—');
}

export function platformsLabel(ids, catalog = FALLBACK_PLATFORMS) {
  if (!Array.isArray(ids) || !ids.length) return '—';
  return ids.map((id) => platformLabel(id, catalog)).join(', ');
}

/**
 * Paket konten siap tempel untuk upload manual / keranjang kuning.
 * Menggunakan metadata AI per platform (judul, deskripsi, hashtag, keywords, meta)
 * bila tersedia; fallback ke naskah lama untuk job sebelum alur metadata.
 */
export function buildContentPackage(job, platformIds = []) {
  const platformMetadata = job?.platform_metadata && typeof job.platform_metadata === 'object' ? job.platform_metadata : null;
  const lines = [];

  if (platformMetadata) {
    const requested = Array.isArray(platformIds) && platformIds.length
      ? platformIds
      : (Array.isArray(job?.target_platforms) && job.target_platforms.length
        ? job.target_platforms
        : FALLBACK_PLATFORMS.map((item) => item.id));
    const withMeta = requested.filter((id) => platformMetadata[id]);
    const ids = withMeta.length ? withMeta : Object.keys(platformMetadata);

    for (const id of ids) {
      const meta = platformMetadata[id] || {};
      lines.push(`=== ${platformLabel(id).toUpperCase()} ===`);
      lines.push(`JUDUL:\n${meta.title || '(belum ada judul)'}`);
      lines.push(`DESKRIPSI / CAPTION:\n${meta.description || '(belum ada deskripsi)'}`);
      lines.push(`HASHTAGS:\n${(meta.hashtags || []).join(' ') || '(belum ada hashtag)'}`);
      const metaLines = [];
      if (Array.isArray(meta.keywords) && meta.keywords.length) metaLines.push(`Keywords: ${meta.keywords.join(', ')}`);
      if (meta.meta?.cover_text) metaLines.push(`Cover text: ${meta.meta.cover_text}`);
      if (meta.meta?.audience) metaLines.push(`Target audiens: ${meta.meta.audience}`);
      if (meta.meta?.posting_tip) metaLines.push(`Tips posting: ${meta.meta.posting_tip}`);
      if (meta.meta?.notes) metaLines.push(`Catatan: ${meta.meta.notes}`);
      if (metaLines.length) lines.push(`META:\n${metaLines.join('\n')}`);
      lines.push('');
    }
  } else {
    const title = String(job?.custom_title || job?.title || '').trim() || 'Tanpa judul';
    const caption = String(job?.naskah || job?.script_text || '').trim();
    lines.push(`JUDUL:\n${title}`);
    lines.push('');
    lines.push(`DESKRIPSI / CAPTION:\n${caption || '(metadata belum dibuat — klik Generate Metadata AI di Edit Video Studio)'}`);
  }

  if (job?.source_url) {
    lines.push('', `SUMBER:\n${job.source_url}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Deskripsi event SSE untuk ActivityFeed (legacy) & Terminal Log Real-Time
// ---------------------------------------------------------------------------
export function describeEvent(event) {
  if (!event?.type) return null;
  switch (event.type) {
    case 'scrape.started':
      return { tone: 'blue', text: `Mulai scrape: ${event.url}` };
    case 'scrape.completed':
      return { tone: 'green', text: `Scrape selesai: ${event.title}` };
    case 'scrape.failed':
      return { tone: 'red', text: `Scrape gagal: ${event.message}` };
    case 'produce.started':
      return { tone: 'amber', text: `Produksi dimulai: ${event.title || event.jobId}` };
    case 'produce.step': {
      const labels = {
        metadata: 'Metadata AI (judul/deskripsi/hashtag/meta)',
        script: 'Naskah Gemini (legacy)',
        voiceover: 'Voiceover ElevenLabs (legacy)',
        captions: 'Caption ASS/SRT',
        render: 'Edit / render FFmpeg'
      };
      const statuses = { started: 'berjalan', queued: 'dalam antrean', completed: 'selesai', failed: 'gagal' };
      return {
        tone: event.status === 'completed' ? 'green' : 'amber',
        text: `${labels[event.step] || event.step} ${statuses[event.status] || event.status}${event.detail ? ` · ${event.detail}` : ''}`
      };
    }
    case 'render.attempt':
      if (event.ok) return { tone: 'green', text: `Render ${event.encoder} berhasil (${(Number(event.durationMs || 0) / 1000).toFixed(1)} dtk)` };
      return { tone: 'yellow', text: `Render ${event.encoder} gagal, mencoba fallback libx264` };
    case 'produce.completed':
      return { tone: 'green', text: `Produksi selesai: ${event.title || event.jobId} (${event.encoder})` };
    case 'produce.failed':
      return { tone: 'red', text: `Produksi gagal: ${event.message}` };
    case 'produce.script.ready':
      return { tone: 'green', text: `Naskah siap: ${event.title || event.jobId}${event.segments ? ` · ${event.segments} segmen` : ''}` };
    case 'produce.voiceover.ready':
      return { tone: 'green', text: `Voiceover siap: ${event.title || event.jobId}${event.durationSeconds ? ` · ${event.durationSeconds} dtk` : ''}` };
    case 'produce.render.ready':
      return { tone: 'green', text: `Video final siap: ${event.title || event.jobId} (${event.encoder})` };
    case 'produce.metadata.ready':
      return { tone: 'green', text: `Metadata AI siap: ${event.title || event.jobId}${event.platforms ? ` · ${event.platforms} platform` : ''}` };
    case 'produce.metadata.saved':
      return { tone: 'green', text: `Metadata AI disimpan manual: ${event.title || event.jobId}` };
    case 'produce.log':
      return {
        tone: event.level === 'error' ? 'red' : event.level === 'warn' ? 'yellow' : 'amber',
        text: `${event.stage === 'render' ? 'FFmpeg' : event.stage === 'voiceover' ? 'ElevenLabs' : ['script', 'metadata'].includes(event.stage) ? 'Gemini' : 'Produksi'}: ${event.message}`
      };
    case 'render.encoder.probe':
      if (event.available) return { tone: 'green', text: `Probe encoder ${event.encoder}: tersedia (${event.durationMs} ms)` };
      return { tone: 'yellow', text: `Probe encoder ${event.encoder} gagal — fallback otomatis libx264` };
    case 'publish.scheduled':
      return { tone: 'violet', text: `Dijadwalkan: ${event.title || event.jobId} · ${formatDate(event.scheduleAt)}` };
    case 'publish.posted':
    case 'publish.published':
      return { tone: 'green', text: `Ditandai Posted: ${event.title || event.jobId}` };
    case 'publish.folder.opened':
      return { tone: 'blue', text: `Folder final dibuka: ${event.folder || ''}` };
    case 'analytics.updated':
      return { tone: 'amber', text: `Evaluasi ${String(event.milestone || '').toUpperCase()} ${event.title || event.jobId}: ${event.statusPerforma || ''}` };
    case 'analytics.winning':
      return { tone: 'green', text: `Winning hook dipelajari: ${event.title || event.jobId} · ${event.hookPattern || 'pola hook'}` };
    case 'analytics.winning.removed':
      return { tone: 'yellow', text: `Winning hook dihapus: ${event.jobId || event.hookId || ''}` };
    case 'settings.updated':
      return { tone: 'green', text: `Preset ${event.section} diperbarui: ${(event.changed || []).join(', ')}` };
    case 'sheets.error':
      return { tone: 'yellow', text: `Google Sheets: ${event.message}` };
    case 'sheets.fallback':
      return { tone: 'yellow', text: `Google Sheets fallback lokal: ${event.message}` };
    case 'sheets.synced':
      return { tone: 'green', text: `Google Sheets: ${event.message}` };
    case 'scrape.log':
      return {
        tone: event.level === 'error' ? 'red' : event.level === 'warn' ? 'yellow' : 'blue',
        text: `yt-dlp: ${event.message}`
      };
    case 'scrape.retry':
      return { tone: 'yellow', text: `Retry ${event.stage} (${event.attempt}/${event.maxRetries}): ${event.error}` };
    case 'task.progress': {
      const pct = Number.isFinite(Number(event.percent)) ? `${Number(event.percent).toFixed(0)}%` : '';
      const eta = event.etaSeconds !== null && event.etaSeconds !== undefined ? ` · sisa ${formatEta(event.etaSeconds)}` : '';
      const detail = event.detail ? ` · ${event.detail}` : '';
      const status = event.status === 'completed' ? 'selesai' : event.status === 'failed' ? 'gagal' : 'berjalan';
      return { tone: event.status === 'failed' ? 'red' : event.status === 'completed' ? 'green' : 'amber', text: `${event.label || event.step}: ${status} ${pct}${eta}${detail}` };
    }
    case 'job.created':
      return { tone: 'blue', text: `Job baru tercatat: ${event.job?.title || event.job?.id}` };
    default:
      return null;
  }
}

const TERMINAL_SOURCES = {
  'yt-dlp': 'YT-DLP',
  gemini: 'GEMINI',
  elevenlabs: 'ELEVENLABS',
  ffmpeg: 'FFMPEG',
  produce: 'PRODUCE',
  publish: 'PUBLISH',
  sheets: 'SHEETS',
  queue: 'QUEUE',
  settings: 'SETTINGS',
  analytics: 'ANALYTICS',
  evaluator: 'ANALYTICS',
  app: 'APP',
  api: 'API',
  scrape: 'YT-DLP'
};

export function terminalSourceLabel(source) {
  const key = String(source || 'app').toLowerCase();
  return TERMINAL_SOURCES[key] || key.toUpperCase();
}

/**
 * Ubah satu event SSE menjadi baris terminal: { source, tone, level, text, at }.
 * Mengembalikan null untuk event yang tidak relevan.
 */
export function terminalLineFromEvent(event) {
  if (!event?.type) return null;
  const base = { at: event.at || '', level: event.level || 'info', type: event.type };
  const type = event.type;
  const jobLabel = event.title || (event.jobId ? String(event.jobId).slice(0, 8) : '');

  switch (type) {
    case 'scrape.log':
      return { ...base, source: 'yt-dlp', text: event.message || '' };
    case 'scrape.progress':
      return { ...base, source: 'yt-dlp', text: `${event.message || `progres unduhan${event.percent !== undefined ? ` ${event.percent}%` : ''}`}${event.etaSeconds !== null && event.etaSeconds !== undefined ? ` · sisa ${formatEta(event.etaSeconds)}` : ''}${event.speed ? ` · ${event.speed}` : ''}` };
    case 'task.progress': {
      const pct = Number.isFinite(Number(event.percent)) ? `${Number(event.percent).toFixed(0)}%` : '—';
      const eta = event.status === 'running' && event.etaSeconds !== null && event.etaSeconds !== undefined ? ` · sisa ${formatEta(event.etaSeconds)}` : '';
      const statusLabel = event.status === 'completed' ? 'selesai' : event.status === 'failed' ? 'gagal' : 'berjalan';
      const level = event.status === 'failed' ? 'error' : event.status === 'completed' ? 'success' : 'info';
      const source = event.step === 'voiceover' ? 'elevenlabs' : ['script', 'metadata'].includes(event.step) ? 'gemini' : event.step === 'scrape' ? 'yt-dlp' : event.step === 'sheets' ? 'sheets' : 'ffmpeg';
      return { ...base, source, level, type: 'task.progress', text: `[${event.step || 'task'}] ${event.label || 'Pemrosesan'} ${statusLabel} ${pct}${eta}${event.detail ? ` · ${event.detail}` : ''}` };
    }
    case 'scrape.retry':
      return { ...base, source: 'yt-dlp', level: 'warn', text: `retry ${event.stage} (${event.attempt}/${event.maxRetries}): ${event.error || ''}` };
    case 'scrape.request':
      return { ...base, source: 'yt-dlp', text: `permintaan scrape batch: ${event.total ?? '?'} URL (maks ${event.maxConcurrent ?? 2} paralel)` };
    case 'scrape.started':
      return { ...base, source: 'yt-dlp', text: `mulai unduh: ${event.url || ''}` };
    case 'scrape.completed':
      return { ...base, source: 'yt-dlp', level: 'success', text: `selesai: ${event.title || event.jobId || ''}` };
    case 'scrape.failed':
      return { ...base, source: 'yt-dlp', level: 'error', text: `gagal: ${event.message || ''}` };

    case 'produce.log': {
      const stage = String(event.stage || '');
      const source = stage === 'voiceover'
        ? 'elevenlabs'
        : ['script', 'metadata'].includes(stage)
          ? 'gemini'
          : ['render', 'probe', 'captions'].includes(stage)
            ? 'ffmpeg'
            : 'produce';
      const prefix = stage ? `[${stage}] ` : '';
      const message = String(event.message || '');
      const encoderSuffix = event.encoder && !message.includes(String(event.encoder)) ? ` (${event.encoder})` : '';
      return { ...base, source, text: `${prefix}${message}${encoderSuffix}` };
    }
    case 'produce.step': {
      const source = event.step === 'voiceover' ? 'elevenlabs' : ['script', 'metadata'].includes(event.step) ? 'gemini' : 'ffmpeg';
      const level = event.status === 'failed' ? 'error' : event.status === 'completed' ? 'success' : 'info';
      return { ...base, source, level, text: `step ${event.step} → ${event.status}${event.detail ? ` · ${event.detail}` : ''}` };
    }
    case 'produce.started':
      return { ...base, source: 'produce', text: `mulai produksi penuh: ${jobLabel}` };
    case 'produce.completed':
      return { ...base, source: 'produce', level: 'success', text: `produksi selesai: ${jobLabel} (${event.encoder || 'encoder'})` };
    case 'produce.failed':
      return { ...base, source: 'produce', level: 'error', text: `produksi gagal: ${event.step ? `[${event.step}] ` : ''}${event.message || ''}` };
    case 'produce.script.ready':
      return { ...base, source: 'gemini', level: 'success', text: `naskah siap: ${jobLabel}${event.segments ? ` · ${event.segments} segmen` : ''}` };
    case 'produce.voiceover.ready':
      return { ...base, source: 'elevenlabs', level: 'success', text: `voiceover siap: ${jobLabel}${event.durationSeconds ? ` · ${event.durationSeconds} dtk` : ''}` };
    case 'produce.render.ready':
      return { ...base, source: 'ffmpeg', level: 'success', text: `video final siap: ${jobLabel} (${event.encoder || 'encoder'})` };
    case 'produce.metadata.ready':
      return { ...base, source: 'gemini', level: 'success', text: `metadata AI siap: ${jobLabel}${event.platforms ? ` · ${event.platforms} platform` : ''}${event.model ? ` · ${event.model}` : ''}` };
    case 'produce.metadata.saved':
      return { ...base, source: 'gemini', level: 'success', text: `metadata AI disimpan manual: ${jobLabel}` };

    case 'render.queued':
    case 'render.started':
    case 'render.finished':
      return { ...base, source: 'ffmpeg', level: type === 'render.finished' ? 'success' : 'info', text: `${type.replace('render.', 'render ')}${event.jobId ? ` · ${String(event.jobId).slice(0, 8)}` : ''}${event.encoder ? ` · ${event.encoder}` : ''}` };
    case 'render.progress':
      return {
        ...base,
        source: 'ffmpeg',
        text: `progres render ${Number.isFinite(Number(event.percent)) ? `${Number(event.percent).toFixed(0)}%` : ''}${event.seconds !== undefined ? ` · ${Number(event.seconds).toFixed(1)} dtk` : ''}${event.totalSeconds ? ` / ${Number(event.totalSeconds).toFixed(1)} dtk` : ''}${event.etaSeconds !== null && event.etaSeconds !== undefined ? ` · sisa ${formatEta(event.etaSeconds)}` : ''}`
      };
    case 'render.attempt':
      return {
        ...base,
        source: 'ffmpeg',
        level: event.ok ? 'success' : 'warn',
        text: `render ${event.encoder} ${event.ok ? 'berhasil' : 'gagal'} (${(Number(event.durationMs || 0) / 1000).toFixed(1)} dtk)${event.error ? ` — ${String(event.error).slice(0, 180)}` : ''}`
      };
    case 'render.encoder.probe':
      return {
        ...base,
        source: 'ffmpeg',
        level: event.available ? 'success' : 'warn',
        text: `probe encoder ${event.encoder}: ${event.available ? 'tersedia' : `gagal — ${event.error || 'tidak tersedia'}`} (${Number(event.durationMs || 0)} ms)`
      };

    case 'publish.scheduled':
      return { ...base, source: 'publish', level: 'success', text: `dijadwalkan [${event.mode || 'slot'}]: ${jobLabel} · ${formatDate(event.scheduleAt)}${event.platforms?.length ? ` · ${event.platforms.map((id) => platformLabel(id)).join(', ')}` : ''}` };
    case 'publish.posted':
    case 'publish.published':
      return { ...base, source: 'publish', level: 'success', text: `posted: ${jobLabel}${event.platforms?.length ? ` · ${event.platforms.map((id) => platformLabel(id)).join(', ')}` : ''}` };
    case 'publish.folder.opened':
      return { ...base, source: 'publish', text: `folder final dibuka: ${jobLabel}` };

    case 'analytics.updated':
      return {
        ...base,
        source: 'analytics',
        level: 'info',
        text: `evaluasi ${String(event.milestone || '').toUpperCase()} ${jobLabel}: ${event.statusPerforma || '—'}${event.views !== undefined ? ` · ${event.views} views, ${event.likes || 0} likes, ${event.comments || 0} komentar, ${event.clicks || 0} klik` : ''}`
      };
    case 'analytics.winning':
      return {
        ...base,
        source: 'analytics',
        level: 'success',
        text: `winning hook ${jobLabel} (${String(event.milestone || '').toUpperCase()}) dipelajari: ${event.hookPattern || 'pola hook'} · total ${event.winningHooksCount ?? '?'} referensi`
      };
    case 'analytics.winning.removed':
      return {
        ...base,
        source: 'analytics',
        level: 'warn',
        text: `referensi winning hook dihapus · sisa ${event.winningHooksCount ?? '?'} referensi`
      };
    case 'analytics.warning':
      return { ...base, source: 'analytics', level: 'warn', text: event.message || 'peringatan analytics' };

    case 'sheets.synced':
      return { ...base, source: 'sheets', level: 'success', text: event.message || 'tersinkron ke Google Sheets' };
    case 'sheets.error':
      return { ...base, source: 'sheets', level: 'warn', text: `Google Sheets error: ${event.message || ''}` };
    case 'sheets.fallback':
      return { ...base, source: 'sheets', level: 'warn', text: `Google Sheets fallback lokal: ${event.message || ''}` };

    case 'settings.updated':
      return { ...base, source: 'settings', level: 'success', text: `preset ${event.section} diperbarui: ${(event.changed || []).join(', ')}` };

    case 'job.created':
      return { ...base, source: 'queue', text: `job baru: ${event.job?.title || event.job?.id || ''}` };
    case 'job.updated':
      return { ...base, source: 'queue', text: `job ${event.job?.status || ''}: ${event.job?.title || event.job?.id || ''}` };

    case 'log':
      return { ...base, source: event.scope || 'app', text: event.message || '' };

    default:
      return { ...base, source: 'app', text: typeof event.message === 'string' ? event.message : type };
  }
}
