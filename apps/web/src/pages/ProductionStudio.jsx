import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { formatDate, formatDuration, formatRelative } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { StatusPill } from '../components/StatusPill.jsx';
import { ActiveTaskList, ProgressMeter, SelfProgress } from '../components/TaskProgress.jsx';
import { activeTasks } from '../lib/progress.js';

const PLATFORM_IDS = ['tiktok_affiliate', 'ig_reels', 'youtube_shorts', 'fb_pro'];
const PLATFORM_LABELS = {
  tiktok_affiliate: 'TikTok Affiliate',
  ig_reels: 'IG Reels',
  youtube_shorts: 'YouTube Shorts',
  fb_pro: 'FB Pro'
};

const QUEUE_STATUSES = ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'];
const METADATA_STATUSES = ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'];
const RENDER_STATUSES = ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'FAILED'];
const ALL_STATUSES = ['DOWNLOADED', 'SCRIPT_READY', 'FAILED'];
const FINAL_STATUSES = ['EDITED', 'SCHEDULED', 'POSTED', 'PUBLISHED'];

const FILTERS = [
  { id: 'ALL', label: 'Semua' },
  { id: 'DOWNLOADED', label: 'DOWNLOADED' },
  { id: 'SCRIPT_READY', label: 'Metadata siap' },
  { id: 'EDITED', label: 'EDITED' },
  { id: 'FAILED', label: 'Gagal' }
];

const ACTION_LABELS = {
  metadata: 'Gemini sedang menulis judul, deskripsi, hashtag, keywords & meta 4 platform...',
  saveMetadata: 'Menyimpan metadata per platform...',
  render: 'FFmpeg (GPU NVENC) sedang merender video final: audio asli dibuang, voiceover ElevenLabs dipakai penuh, trim outro + zoom 1.12x + B-roll produk (antrean serial maks 1 job)...',
  all: 'Edit otomatis penuh: Metadata AI Gemini → Render FFmpeg NVENC (voiceover + B-roll produk)...',
  broll: 'Mengunggah file visual produk (B-Roll) ke folder job...'
};

const EMPTY_PLATFORM_DRAFT = {
  title: '',
  description: '',
  hashtags: '',
  keywords: '',
  cover_text: '',
  audience: '',
  posting_tip: '',
  notes: ''
};

function sortByUpdated(jobs) {
  return [...jobs].sort((a, b) => {
    const left = Date.parse(b.updated_at || b.created_at || 0) || 0;
    const right = Date.parse(a.updated_at || a.created_at || 0) || 0;
    return left - right;
  });
}

function toDraft(platforms) {
  const draft = {};
  for (const id of PLATFORM_IDS) {
    const entry = platforms?.[id] || {};
    draft[id] = {
      title: entry.title || '',
      description: entry.description || '',
      hashtags: Array.isArray(entry.hashtags) ? entry.hashtags.join(' ') : '',
      keywords: Array.isArray(entry.keywords) ? entry.keywords.join(', ') : '',
      cover_text: entry.meta?.cover_text || '',
      audience: entry.meta?.audience || '',
      posting_tip: entry.meta?.posting_tip || '',
      notes: entry.meta?.notes || ''
    };
  }
  return draft;
}

function fromDraft(draft) {
  const platforms = {};
  for (const id of PLATFORM_IDS) {
    const d = draft?.[id] || {};
    platforms[id] = {
      title: String(d.title || '').trim(),
      description: String(d.description || '').trim(),
      hashtags: String(d.hashtags || '').split(/[\s,]+/).map((tag) => tag.trim()).filter(Boolean),
      keywords: String(d.keywords || '').split(/[,;\n]+/).map((item) => item.trim()).filter(Boolean),
      meta: {
        cover_text: String(d.cover_text || '').trim(),
        audience: String(d.audience || '').trim(),
        posting_tip: String(d.posting_tip || '').trim(),
        notes: String(d.notes || '').trim()
      }
    };
  }
  return platforms;
}

function hasMetadata(platforms) {
  if (!platforms || typeof platforms !== 'object') return false;
  return PLATFORM_IDS.some((id) => {
    const entry = platforms[id];
    return Boolean(entry && (entry.title || entry.description || (Array.isArray(entry.hashtags) && entry.hashtags.length)));
  });
}

export function ProductionStudio({ status, jobs, events = [], onRefresh, notify, onNavigate }) {
  const [filter, setFilter] = useState('ALL');
  const [selectedId, setSelectedId] = useState(null);
  const [action, setAction] = useState(null); // { jobId, type }
  const [actionError, setActionError] = useState(null); // { jobId, message }
  const [topic, setTopic] = useState('');
  const [activePlatform, setActivePlatform] = useState('tiktok_affiliate');
  const [metaDraft, setMetaDraft] = useState(() => toDraft(null));
  const [metaDraftJobId, setMetaDraftJobId] = useState(null);
  const [metaDirty, setMetaDirty] = useState(false);
  const [editForm, setEditForm] = useState({ trimStart: '', trimEnd: '', muteAudio: false });
  const [brollFile, setBrollFile] = useState(null);
  const [brollProgress, setBrollProgress] = useState(null);

  const lastServerMetaRef = useRef({ jobId: null, json: '' });
  const brollInputRef = useRef(null);

  const caps = status?.capabilities;
  const geminiReady = Boolean(caps?.gemini?.configured);
  const ffmpegReady = Boolean(caps?.binaries?.ffmpeg?.available && caps?.binaries?.ffprobe?.available);

  const queueJobs = useMemo(
    () => sortByUpdated((jobs || []).filter((job) => QUEUE_STATUSES.includes(job.status))),
    [jobs]
  );

  const counts = useMemo(() => {
    const result = { ALL: queueJobs.length, DOWNLOADED: 0, SCRIPT_READY: 0, EDITED: 0, FAILED: 0 };
    for (const job of queueJobs) {
      if (result[job.status] !== undefined) result[job.status] += 1;
    }
    return result;
  }, [queueJobs]);

  const visibleJobs = useMemo(
    () => (filter === 'ALL' ? queueJobs : queueJobs.filter((job) => job.status === filter)),
    [queueJobs, filter]
  );

  const selectedJob = useMemo(
    () => (jobs || []).find((job) => job.id === selectedId) || null,
    [jobs, selectedId]
  );

  // Task aktif (task.progress SSE) untuk job terpilih: metadata, naskah, voiceover, render.
  const jobTasks = useMemo(
    () => activeTasks(events, { jobId: selectedJob?.id || null }),
    [events, selectedJob?.id]
  );

  // Pilih job pertama di antrean bila belum ada / job terpilih hilang.
  useEffect(() => {
    if (selectedId && (jobs || []).some((job) => job.id === selectedId)) return;
    setSelectedId(queueJobs[0]?.id || null);
  }, [jobs, queueJobs, selectedId]);

  const serverPlatforms = selectedJob?.platform_metadata || null;
  const serverMetaJson = useMemo(() => JSON.stringify(serverPlatforms || null), [serverPlatforms]);

  // Sinkronkan draft metadata & opsi edit dengan job terpilih tanpa menimpa ketikan pengguna.
  useEffect(() => {
    if (!selectedJob) {
      lastServerMetaRef.current = { jobId: null, json: '' };
      setMetaDraftJobId(null);
      setMetaDraft(toDraft(null));
      setMetaDirty(false);
      return;
    }
    if (selectedJob.id !== metaDraftJobId) {
      lastServerMetaRef.current = { jobId: selectedJob.id, json: serverMetaJson };
      setMetaDraftJobId(selectedJob.id);
      setMetaDraft(toDraft(selectedJob.platform_metadata));
      setMetaDirty(false);
      setEditForm({
        trimStart: selectedJob.edit_trim_start !== undefined && selectedJob.edit_trim_start !== null ? String(selectedJob.edit_trim_start) : '',
        trimEnd: selectedJob.edit_trim_end !== undefined && selectedJob.edit_trim_end !== null ? String(selectedJob.edit_trim_end) : '',
        muteAudio: Boolean(selectedJob.edit_mute_audio)
      });
      setActionError((prev) => (prev && prev.jobId !== selectedJob.id ? null : prev));
      setBrollFile(null);
      return;
    }
    const lastServer = lastServerMetaRef.current;
    if (lastServer.jobId !== selectedJob.id) {
      lastServerMetaRef.current = { jobId: selectedJob.id, json: serverMetaJson };
      return;
    }
    if (serverMetaJson !== lastServer.json) {
      lastServerMetaRef.current = { jobId: selectedJob.id, json: serverMetaJson };
      if (!metaDirty) setMetaDraft(toDraft(selectedJob.platform_metadata));
    }
  }, [selectedJob, serverMetaJson, metaDraftJobId, metaDirty]);

  const busy = Boolean(action);
  const busyHere = Boolean(action && selectedJob && action.jobId === selectedJob.id);
  const busyType = busyHere ? action.type : null;
  const hasFinal = Boolean(selectedJob?.final_video_path) && FINAL_STATUSES.includes(selectedJob?.status);
  const hasSource = Boolean(selectedJob?.local_path);
  const metadataReadyCount = PLATFORM_IDS.filter((id) => Boolean(metaDraft[id]?.title || metaDraft[id]?.description)).length;

  function buildEditPayload() {
    const payload = {
      trimStart: editForm.trimStart === '' ? 0 : Number(editForm.trimStart),
      muteAudio: Boolean(editForm.muteAudio)
    };
    if (editForm.trimEnd !== '') payload.trimEnd = Number(editForm.trimEnd);
    return payload;
  }

  function applyEditFormFromJob(job) {
    setEditForm({
      trimStart: job?.edit_trim_start !== undefined && job?.edit_trim_start !== null ? String(job.edit_trim_start) : '',
      trimEnd: job?.edit_trim_end !== undefined && job?.edit_trim_end !== null ? String(job.edit_trim_end) : '',
      muteAudio: Boolean(job?.edit_mute_audio)
    });
  }

  function disabledReason(type) {
    if (!selectedJob) return 'Pilih job terlebih dahulu.';
    if (busy) return 'Ada proses yang sedang berjalan.';
    const job = selectedJob;
    switch (type) {
      case 'metadata':
        if (!METADATA_STATUSES.includes(job.status)) return `Tidak tersedia untuk status ${job.status}.`;
        if (!geminiReady) return 'GEMINI_API_KEY belum diisi di .env.';
        return '';
      case 'saveMetadata': {
        if (!METADATA_STATUSES.includes(job.status)) return `Tidak tersedia untuk status ${job.status}.`;
        const anyText = PLATFORM_IDS.some((id) => Object.values(metaDraft[id] || {}).some((value) => String(value).trim() !== ''));
        if (!anyText) return 'Metadata masih kosong — klik Generate Metadata AI atau isi manual dulu.';
        return '';
      }
      case 'render':
        if (!RENDER_STATUSES.includes(job.status)) return `Butuh status DOWNLOADED/SCRIPT_READY/EDITED/FAILED (sekarang ${job.status}).`;
        if (!ffmpegReady) return 'FFmpeg/ffprobe belum terdeteksi.';
        return '';
      case 'all': {
        if (!ALL_STATUSES.includes(job.status)) return `Edit otomatis hanya untuk DOWNLOADED/SCRIPT_READY/FAILED (sekarang ${job.status}).`;
        const missing = [];
        if (!geminiReady) missing.push('GEMINI_API_KEY');
        if (!ffmpegReady) missing.push('FFmpeg/ffprobe');
        if (missing.length) return `Belum siap: ${missing.join(', ')}.`;
        return '';
      }
      default:
        return '';
    }
  }

  async function uploadBroll() {
    if (!selectedJob || busy || !brollFile) return;
    const jobId = selectedJob.id;
    setAction({ jobId, type: 'broll' });
    setActionError(null);
    setBrollProgress({ percent: 0, etaSeconds: null, loaded: 0, total: brollFile.size || 0, elapsedMs: 0 });
    try {
      const res = await api.upload(`/produce/${jobId}/product-broll`, brollFile, brollFile.name, {
        onProgress: (info) => setBrollProgress((previous) => ({ ...(previous || {}), ...info, percent: info.percent, etaSeconds: info.etaSeconds }))
      });
      setBrollProgress((previous) => ({ ...(previous || {}), percent: 100, etaSeconds: 0, elapsedMs: previous?.elapsedMs || 0 }));
      setBrollFile(null);
      if (brollInputRef.current) brollInputRef.current.value = '';
      notify(`B-Roll produk terunggah: ${res.product_broll?.filename || 'product_broll'} (tampil di 5 detik terakhir saat render).`, 'success');
    } catch (err) {
      setActionError({ jobId, message: err.message });
      notify(err.message, 'error');
    } finally {
      setAction(null);
      setBrollProgress(null);
      await onRefresh();
    }
  }

  async function runAction(type) {
    if (!selectedJob || busy) return;
    const reason = disabledReason(type);
    if (reason) {
      setActionError({ jobId: selectedJob.id, message: reason });
      return;
    }

    const jobId = selectedJob.id;
    setAction({ jobId, type });
    setActionError(null);

    try {
      if (type === 'metadata') {
        const res = await api.post(`/produce/${jobId}/metadata`, { topic: topic.trim() || undefined });
        const platforms = res.metadata?.platforms || res.job?.platform_metadata || {};
        lastServerMetaRef.current = { jobId, json: JSON.stringify(res.job?.platform_metadata || platforms) };
        setMetaDraftJobId(jobId);
        setMetaDraft(toDraft(platforms));
        setMetaDirty(false);
        setTopic('');
        notify(`Metadata AI siap untuk ${PLATFORM_IDS.length} platform (${res.metadata?.model || 'Gemini'}).`, 'success');
      } else if (type === 'saveMetadata') {
        const res = await api.patch(`/produce/${jobId}/metadata`, { platforms: fromDraft(metaDraft) });
        const savedPlatforms = res.metadata?.platforms || res.job?.platform_metadata || {};
        lastServerMetaRef.current = { jobId, json: JSON.stringify(res.job?.platform_metadata || savedPlatforms) };
        setMetaDraft(toDraft(savedPlatforms));
        setMetaDirty(false);
        notify(`Metadata per platform disimpan: ${res.job?.title || 'job'}.`, 'success');
      } else if (type === 'render') {
        const res = await api.post(`/produce/${jobId}/render`, buildEditPayload());
        applyEditFormFromJob(res.job);
        const editInfo = res.render?.edit || {};
        const trimInfo = editInfo.trimStart > 0 ? ` · trim ${editInfo.trimStart}-${editInfo.trimEnd ?? 'akhir'} dtk` : '';
        const audioInfo = res.render?.voiceover ? 'voiceover ElevenLabs' : 'audio asli';
        const brollInfo = res.render?.productBroll ? ' + B-roll produk' : '';
        notify(`Video final selesai dirender: ${res.render?.encoder || 'encoder'} dalam ${((res.render?.durationMs || 0) / 1000).toFixed(1)} dtk · ${audioInfo}${brollInfo}${trimInfo}.`, 'success');
      } else if (type === 'all') {
        const res = await api.post(`/produce/${jobId}/all`, { topic: topic.trim() || undefined, ...buildEditPayload() });
        const platforms = res.metadata?.platforms || res.job?.platform_metadata || {};
        lastServerMetaRef.current = { jobId, json: JSON.stringify(res.job?.platform_metadata || platforms) };
        setMetaDraftJobId(jobId);
        setMetaDraft(toDraft(platforms));
        setMetaDirty(false);
        setTopic('');
        applyEditFormFromJob(res.job);
        notify(`Edit otomatis selesai: metadata 4 platform + video final (${res.render?.encoder || 'encoder'}, ${res.render?.voiceover ? 'voiceover ElevenLabs' : 'audio asli'}${res.render?.productBroll ? ' + B-roll produk' : ''}).`, 'success');
      }
    } catch (err) {
      setActionError({ jobId, message: err.message });
      notify(err.message, 'error');
    } finally {
      setAction(null);
      await onRefresh();
    }
  }

  const steps = selectedJob ? [
    {
      key: 'metadata',
      label: 'Metadata AI Multi-Platform',
      icon: 'sparkles',
      done: hasMetadata(selectedJob.platform_metadata),
      running: busyHere && (busyType === 'metadata' || busyType === 'all' || busyType === 'saveMetadata'),
      detail: hasMetadata(selectedJob.platform_metadata)
        ? `${selectedJob.metadata_model || 'Gemini'} · ${metadataReadyCount}/4 platform${selectedJob.metadata_edited ? ' · diedit manual' : ''}`
        : 'Belum ada metadata (judul, deskripsi, hashtag, meta)'
    },
    {
      key: 'render',
      label: 'Edit / Render Video Final',
      icon: 'cpu',
      done: hasFinal,
      running: busyHere && (busyType === 'render' || busyType === 'all'),
      detail: hasFinal
        ? `${selectedJob.render_encoder || 'encoder'} · 1080×1920${selectedJob.edit_trim_start ? ` · trim ${selectedJob.edit_trim_start}-${selectedJob.edit_trim_end ?? 'akhir'} dtk` : ''} · ${selectedJob.status === 'EDITED' ? 'audio final (voiceover/sumber)' : 'audio asli'} · ${formatDate(selectedJob.rendered_at || selectedJob.updated_at)}`
        : 'Siap dirender: voiceover + trim outro + zoom 1.12x + subtitle kotak + B-Roll produk'
    }
  ] : [];

  const showMissingConfig = !geminiReady || !ffmpegReady;
  const errorHere = actionError && selectedJob && actionError.jobId === selectedJob.id ? actionError.message : '';
  const currentBusyType = busyHere ? busyType : null;
  const activeDraft = metaDraft[activePlatform] || EMPTY_PLATFORM_DRAFT;

  function updateDraftField(field, value) {
    setMetaDraft((previous) => ({
      ...previous,
      [activePlatform]: { ...(previous[activePlatform] || EMPTY_PLATFORM_DRAFT), [field]: value }
    }));
    setMetaDirty(true);
  }

  return (
    <div className="stack">
      {showMissingConfig && (
        <div className="notice notice-warn">
          <Icon name="alert" size={18} />
          <div>
            <strong>Sebagian layanan edit video belum siap.</strong>
            <p>
              {!geminiReady && 'GEMINI_API_KEY belum diisi (Generate Metadata AI nonaktif). '}
              {!ffmpegReady && 'FFmpeg/ffprobe belum terdeteksi (Render/Edit Video nonaktif). '}
              Isi <code>.env</code> lalu restart API. Edit metadata manual tetap bisa dipakai.
            </p>
          </div>
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Modul 2 · Alur Scrape → Edit Video → Publish</p>
            <h2>Pilih video hasil scrape untuk diedit.</h2>
            <p className="muted small">
              Menampilkan job <code>DOWNLOADED</code>, <code>SCRIPT_READY</code> (metadata siap), <code>EDITED</code> (video final siap), dan <code>FAILED</code>.
              Video final memakai voiceover ElevenLabs (<code>assets/voiceover.mp3</code>) bila tersedia sehingga audio asli sumber dibuang 100%; dilengkapi trim outro, zoom 1.12x, subtitle kotak penuh, dan B-Roll produk.
            </p>
          </div>
          <span className="count-chip">{queueJobs.length} job</span>
        </div>

        <div className="chip-row filter-row">
          {FILTERS.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`filter-chip ${filter === item.id ? 'active' : ''}`}
              onClick={() => setFilter(item.id)}
            >
              {item.label} <span>{counts[item.id] ?? 0}</span>
            </button>
          ))}
        </div>

        {queueJobs.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><Icon name="wand" size={24} /></span>
            <h4>Belum ada video untuk diedit.</h4>
            <p>Scrape video baru di Scrape Studio, lalu kembali ke sini untuk melihat preview, mengedit video, dan membuat metadata AI per platform.</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate('scrape')}>
              Ke Scrape Studio <Icon name="arrowRight" size={15} />
            </button>
          </div>
        ) : visibleJobs.length === 0 ? (
          <div className="empty-state compact">
            <span className="empty-icon"><Icon name="film" size={22} /></span>
            <h4>Tidak ada job dengan filter ini.</h4>
            <p>Pilih filter lain atau ubah ke "Semua".</p>
          </div>
        ) : (
          <div className="job-picker-grid">
            {visibleJobs.map((job) => {
              const hasMeta = hasMetadata(job.platform_metadata);
              const hasVideo = Boolean(job.final_video_path) && FINAL_STATUSES.includes(job.status);
              return (
                <button
                  type="button"
                  key={job.id}
                  className={`job-pick ${selectedId === job.id ? 'selected' : ''}`}
                  onClick={() => setSelectedId(job.id)}
                  aria-pressed={selectedId === job.id}
                >
                  <span className="job-pick-top">
                    <StatusPill status={job.status} />
                    <span className="job-pick-time">{formatRelative(job.updated_at)}</span>
                  </span>
                  <strong className="job-pick-title">{job.title || 'Tanpa judul'}</strong>
                  <span className="job-pick-meta">
                    {job.source_platform || 'video'} · {formatDuration(job.duration_seconds)} · {formatDate(job.updated_at)}
                  </span>
                  <span className="job-pick-flags">
                    <span className={job.local_path ? 'ok' : ''}><Icon name="play" size={12} /> Sumber</span>
                    <span className={hasMeta ? 'ok' : ''}><Icon name="sparkles" size={12} /> Metadata</span>
                    <span className={hasVideo ? 'ok' : ''}><Icon name="film" size={12} /> Final</span>
                  </span>
                  {job.status === 'FAILED' && job.last_error && (
                    <span className="job-pick-error">{job.last_error}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {selectedJob ? (
        <section className={`panel workspace ${busyHere ? 'is-running' : ''}`}>
          <div className="panel-head workspace-head">
            <div>
              <p className="eyebrow">Workspace Edit Video &amp; Metadata</p>
              <h2>{selectedJob.title || 'Tanpa judul'}</h2>
              <p className="muted small">
                {selectedJob.source_platform || 'video'} · {formatDuration(selectedJob.duration_seconds)} · ID {String(selectedJob.id).slice(0, 8)}
                {' · '}diperbarui {formatDate(selectedJob.updated_at)}
              </p>
            </div>
            <div className="workspace-head-right">
              <StatusPill status={selectedJob.status} />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate('scrape')}>
                <Icon name="download" size={14} /> Ke Scrape
              </button>
            </div>
          </div>

          <div className="path-box workspace-source">
            <span>Video mentah hasil scrape (Drive D)</span>
            <code>{selectedJob.local_path || '—'}</code>
          </div>

          <div className="workspace-grid">
            <div className="workspace-main">
              <div className="action-bar">
                <label className="field action-topic">
                  <span className="field-label">Arahan / topik Gemini <span className="optional">opsional untuk Generate Metadata AI</span></span>
                  <div className="input-shell input-shell-sm">
                    <Icon name="wand" size={15} />
                    <input
                      type="text"
                      value={topic}
                      onChange={(event) => setTopic(event.target.value)}
                      placeholder="mis. fokus ke fitur praktis & harga promo"
                      disabled={busy}
                      maxLength={240}
                    />
                  </div>
                </label>

                <div className="action-buttons">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => runAction('metadata')}
                    disabled={Boolean(disabledReason('metadata'))}
                    title={disabledReason('metadata') || 'Gemini menulis judul, deskripsi, hashtag & meta 4 platform'}
                  >
                    {currentBusyType === 'metadata' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="sparkles" size={16} />}
                    Generate Metadata AI
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => runAction('render')}
                    disabled={Boolean(disabledReason('render'))}
                    title={disabledReason('render') || 'Edit & render video final FFmpeg h264_nvenc (fallback libx264), tanpa voiceover'}
                  >
                    {currentBusyType === 'render' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="cpu" size={16} />}
                    Edit / Render Video Final
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => runAction('all')}
                    disabled={Boolean(disabledReason('all'))}
                    title={disabledReason('all') || 'Jalankan Metadata AI → Render video final sekaligus'}
                  >
                    {currentBusyType === 'all' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="rocket" size={16} />}
                    Edit Otomatis (Metadata + Video)
                  </button>
                </div>
              </div>

              {busyHere && (
                <div className="busy-banner progress-banner" role="status">
                  <div className="busy-banner-head">
                    <Icon name="loader" size={16} className="spin" />
                    <span>{ACTION_LABELS[busyType] || 'Memproses...'}</span>
                  </div>
                  {busyType === 'broll' && jobTasks.length === 0 ? (
                    <ProgressMeter
                      percent={brollProgress?.percent ?? 0}
                      label="Unggah B-Roll Visual Produk"
                      detail={brollProgress?.total ? `${(brollProgress.loaded / 1024).toFixed(0)} / ${(brollProgress.total / 1024).toFixed(0)} KB · ${brollFile?.name || 'file'}` : (brollFile?.name || 'Menyiapkan unggahan...')}
                      etaSeconds={brollProgress?.etaSeconds ?? null}
                      elapsedMs={brollProgress?.elapsedMs ?? 0}
                      status="running"
                    />
                  ) : jobTasks.length > 0 ? (
                    <ActiveTaskList tasks={jobTasks} />
                  ) : (
                    <SelfProgress
                      label={busyType === 'metadata' ? 'Metadata AI 4 Platform' : busyType === 'render' ? 'Render Video Final (FFmpeg)' : busyType === 'saveMetadata' ? 'Simpan Metadata' : 'Edit Otomatis (Metadata + Video)'}
                      detail="Menyiapkan proses di server..."
                      estimatedMs={busyType === 'metadata' ? 16000 : busyType === 'render' ? 25000 : busyType === 'all' ? 45000 : 2500}
                    />
                  )}
                </div>
              )}

              {errorHere && (
                <div className="inline-error" role="alert">
                  <Icon name="alert" size={17} />
                  <span>{errorHere}</span>
                </div>
              )}

              <ol className="steps steps-2">
                {steps.map((step) => {
                  const state = step.running ? 'running' : step.done ? 'done' : 'idle';
                  return (
                    <li key={step.key} className={`step step-${state}`}>
                      <span className={`step-marker ${state}`}>
                        {state === 'done' ? <Icon name="check" size={14} /> : state === 'running' ? <Icon name="loader" size={14} className="spin" /> : <Icon name={step.icon} size={14} />}
                      </span>
                      <span className="step-body">
                        <strong>{step.label}</strong>
                        <span>{step.running ? 'Berjalan...' : step.detail}</span>
                      </span>
                    </li>
                  );
                })}
              </ol>

              <div className="script-card metadata-card">
                <div className="script-head">
                  <div>
                    <p className="eyebrow">Metadata AI Multi-Platform</p>
                    <h3>Judul, deskripsi, hashtag &amp; meta</h3>
                  </div>
                  <div className="script-stats">
                    <span className="stat-chip">{metadataReadyCount}/4 platform</span>
                    {metaDirty && <span className="stat-chip amber">Belum disimpan</span>}
                    {!metaDirty && selectedJob.metadata_edited && <span className="stat-chip green">Diedit manual</span>}
                  </div>
                </div>

                <div className="platform-tabs" role="tablist" aria-label="Pilih platform metadata">
                  {PLATFORM_IDS.map((id) => {
                    const filled = Boolean(metaDraft[id]?.title || metaDraft[id]?.description || selectedJob.platform_metadata?.[id]);
                    return (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={activePlatform === id}
                        className={`platform-tab ${activePlatform === id ? 'active' : ''}`}
                        onClick={() => setActivePlatform(id)}
                      >
                        {PLATFORM_LABELS[id]} {filled && <Icon name="check" size={12} />}
                      </button>
                    );
                  })}
                </div>

                <div className="metadata-form">
                  <label className="field">
                    <span className="field-label">Judul — {PLATFORM_LABELS[activePlatform]}</span>
                    <div className="input-shell input-shell-sm">
                      <Icon name="sparkles" size={15} />
                      <input
                        type="text"
                        value={activeDraft.title}
                        onChange={(event) => updateDraftField('title', event.target.value)}
                        placeholder="Judul menarik siap tempel..."
                        disabled={busy}
                        maxLength={140}
                      />
                    </div>
                  </label>

                  <label className="field">
                    <span className="field-label">Deskripsi / Caption</span>
                    <textarea
                      className="textarea metadata-description"
                      value={activeDraft.description}
                      onChange={(event) => updateDraftField('description', event.target.value)}
                      placeholder="Deskripsi/caption + CTA siap tempel untuk platform ini..."
                      rows={5}
                      disabled={busy}
                    />
                  </label>

                  <div className="form-row">
                    <label className="field">
                      <span className="field-label">Hashtags <span className="optional">pisahkan spasi/koma</span></span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="link" size={15} />
                        <input
                          type="text"
                          value={activeDraft.hashtags}
                          onChange={(event) => updateDraftField('hashtags', event.target.value)}
                          placeholder="#hemat #tips #affiliate"
                          disabled={busy}
                        />
                      </div>
                    </label>
                    <label className="field">
                      <span className="field-label">Keywords <span className="optional">pisahkan koma</span></span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="eye" size={15} />
                        <input
                          type="text"
                          value={activeDraft.keywords}
                          onChange={(event) => updateDraftField('keywords', event.target.value)}
                          placeholder="hemat listrik, tips rumah tangga"
                          disabled={busy}
                        />
                      </div>
                    </label>
                  </div>

                  <div className="form-row metadata-meta-grid">
                    <label className="field">
                      <span className="field-label">Cover text</span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="film" size={15} />
                        <input
                          type="text"
                          value={activeDraft.cover_text}
                          onChange={(event) => updateDraftField('cover_text', event.target.value)}
                          placeholder="Teks thumbnail/cover..."
                          disabled={busy}
                        />
                      </div>
                    </label>
                    <label className="field">
                      <span className="field-label">Target audiens</span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="layers" size={15} />
                        <input
                          type="text"
                          value={activeDraft.audience}
                          onChange={(event) => updateDraftField('audience', event.target.value)}
                          placeholder="mis. ibu rumah tangga, anak kos"
                          disabled={busy}
                        />
                      </div>
                    </label>
                    <label className="field">
                      <span className="field-label">Tips posting</span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="clock" size={15} />
                        <input
                          type="text"
                          value={activeDraft.posting_tip}
                          onChange={(event) => updateDraftField('posting_tip', event.target.value)}
                          placeholder="Jam posting, audio tren, dll."
                          disabled={busy}
                        />
                      </div>
                    </label>
                    <label className="field">
                      <span className="field-label">Catatan</span>
                      <div className="input-shell input-shell-sm">
                        <Icon name="info" size={15} />
                        <input
                          type="text"
                          value={activeDraft.notes}
                          onChange={(event) => updateDraftField('notes', event.target.value)}
                          placeholder="Catatan tambahan untuk platform ini"
                          disabled={busy}
                        />
                      </div>
                    </label>
                  </div>
                </div>

                <div className="script-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => runAction('saveMetadata')}
                    disabled={Boolean(disabledReason('saveMetadata'))}
                    title={disabledReason('saveMetadata') || 'Simpan metadata per platform ke assets/metadata.json'}
                  >
                    {currentBusyType === 'saveMetadata' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="save" size={16} />}
                    Simpan Metadata
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => { setMetaDraft(toDraft(selectedJob.platform_metadata)); setMetaDirty(false); }}
                    disabled={busy || !metaDirty}
                  >
                    Batalkan perubahan
                  </button>
                  <span className="hint">
                    PATCH <code>/api/produce/:jobId/metadata</code> → <code>assets/metadata.json</code>; dipakai Publish Studio saat menyalin paket konten per platform.
                  </span>
                </div>
              </div>

              <div className="voice-card edit-card">
                <div className="voice-head">
                  <span className="voice-icon"><Icon name="cpu" size={17} /></span>
                  <div>
                    <strong>Pengaturan Edit Video</strong>
                    <span>Audio asli sumber dibuang 100% dan diganti <code>assets/voiceover.mp3</code> (fallback audio sumber bila voiceover belum ada). Default trim akhir 3.5 dtk, zoom 1.12x + geser crop, eq ringan, subtitle kotak, encoder h264_nvenc → fallback libx264.</span>
                  </div>
                </div>

                <div className="form-row">
                  <label className="field">
                    <span className="field-label">Trim mulai (detik) <span className="optional">opsional</span></span>
                    <div className="input-shell input-shell-sm">
                      <Icon name="clock" size={15} />
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={editForm.trimStart}
                        onChange={(event) => setEditForm((previous) => ({ ...previous, trimStart: event.target.value }))}
                        placeholder="0"
                        disabled={busy}
                      />
                    </div>
                  </label>
                  <label className="field">
                    <span className="field-label">Trim selesai (detik) <span className="optional">opsional</span></span>
                    <div className="input-shell input-shell-sm">
                      <Icon name="clock" size={15} />
                      <input
                        type="number"
                        min="0"
                        step="0.1"
                        value={editForm.trimEnd}
                        onChange={(event) => setEditForm((previous) => ({ ...previous, trimEnd: event.target.value }))}
                        placeholder="mis. 15"
                        disabled={busy}
                      />
                    </div>
                  </label>
                </div>

                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={editForm.muteAudio}
                    onChange={(event) => setEditForm((previous) => ({ ...previous, muteAudio: event.target.checked }))}
                    disabled={busy}
                  />
                  <span>
                    <strong>Bisukan audio asli</strong>
                    <small>Jika dicentang, video final dibuat tanpa suara (audio diganti senyap).</small>
                  </span>
                </label>

                <p className="hint">
                  <Icon name="info" size={13} /> Video final memakai audio <code>assets/voiceover.mp3</code> (audio asli sumber dibuang 100%), trim outro <code>trim_end_seconds</code> 3.5 dtk, zoom 1.12x + crop bergeser, subtitle <code>BorderStyle=3</code> penuh sampai akhir, dan B-Roll produk di 5 detik terakhir. Hasil: <code>final/ready_to_upload.mp4</code> (1080×1920, 30 fps, H.264 + AAC).
                </p>
              </div>

              <div className="voice-card edit-card">
                <div className="voice-head">
                  <span className="voice-icon"><Icon name="film" size={17} /></span>
                  <div>
                    <strong>B-Roll Visual Produk (CTA Keranjang Kuning)</strong>
                    <span>Unggah gambar/video produk (mp4, mov, webm, jpg, png, webp). File disimpan ke <code>assets/product_broll.&lt;ext&gt;</code> dan otomatis di-overlay sebagai cutaway pada 5 detik terakhir video final.</span>
                  </div>
                </div>

                {selectedJob.product_broll_path ? (
                  <div className="path-box">
                    <span>B-Roll produk aktif (akan tampil di 5 detik terakhir)</span>
                    <code>{selectedJob.product_broll_path}</code>
                  </div>
                ) : (
                  <p className="hint">
                    <Icon name="info" size={13} /> Belum ada B-Roll produk untuk job ini. Tanpa file ini render tetap berjalan normal.
                  </p>
                )}

                <div className="form-row">
                  <label className="field">
                    <span className="field-label">Pilih file visual produk <span className="optional">mp4 / jpg / png</span></span>
                    <input
                      key={`broll-${selectedJob.id}`}
                      ref={brollInputRef}
                      type="file"
                      accept=".mp4,.mov,.m4v,.webm,.mkv,.jpg,.jpeg,.png,.webp,video/*,image/*"
                      onChange={(event) => setBrollFile(event.target.files?.[0] || null)}
                      disabled={busy}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={uploadBroll}
                    disabled={!brollFile || busy}
                    title={brollFile ? `Unggah ${brollFile.name} ke folder job` : 'Pilih file visual produk terlebih dahulu'}
                  >
                    {currentBusyType === 'broll' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="download" size={16} />}
                    Unggah B-Roll Produk
                  </button>
                </div>

                {currentBusyType === 'broll' && jobTasks.length === 0 && (
                  <ProgressMeter
                    percent={brollProgress?.percent ?? 0}
                    label="Mengunggah B-Roll Produk"
                    detail={brollProgress?.total ? `${(brollProgress.loaded / 1024).toFixed(0)} / ${(brollProgress.total / 1024).toFixed(0)} KB` : 'Mengirim file ke folder job...'}
                    etaSeconds={brollProgress?.etaSeconds ?? null}
                    elapsedMs={brollProgress?.elapsedMs ?? 0}
                    status="running"
                  />
                )}
                {currentBusyType === 'broll' && jobTasks.length > 0 && (
                  <ActiveTaskList tasks={jobTasks} />
                )}

                {brollFile && (
                  <p className="hint">
                    <Icon name="info" size={13} /> File dipilih: <strong>{brollFile.name}</strong> ({(brollFile.size / (1024 * 1024)).toFixed(2)} MB). Klik <strong>Unggah B-Roll Produk</strong> sebelum Render.
                  </p>
                )}
              </div>
            </div>

            <aside className="workspace-side">
              {hasSource && (
                <div className="preview-card">
                  <div className="preview-head">
                    <span><Icon name="play" size={17} /> Preview Video Sumber (Hasil Scrape)</span>
                    <span className="platform-badge"><Icon name="globe" size={14} /> {selectedJob.source_platform || 'video'}</span>
                  </div>
                  <div className="video-frame">
                    <video
                      key={`source-${selectedJob.id}-${selectedJob.updated_at || selectedJob.downloaded_at || ''}`}
                      controls
                      playsInline
                      preload="metadata"
                      src={`/api/jobs/${encodeURIComponent(selectedJob.id)}/source-video?v=${encodeURIComponent(selectedJob.updated_at || selectedJob.downloaded_at || '')}`}
                    />
                  </div>
                  <div className="preview-meta">
                    <span><Icon name="clock" size={13} /> {formatDuration(selectedJob.duration_seconds)}</span>
                    <span>{formatDate(selectedJob.downloaded_at || selectedJob.created_at)}</span>
                    <span>audio asli</span>
                  </div>
                  <div className="path-box">
                    <span>Video mentah (Drive D)</span>
                    <code>{selectedJob.local_path}</code>
                  </div>
                  <p className="hint">
                    Diputar langsung dari backend lokal (<code>GET /api/jobs/:id/source-video</code>, Range 206 didukung).
                  </p>
                </div>
              )}

              <div className="preview-card">
                <div className="preview-head">
                  <span><Icon name="film" size={17} /> Preview Video Final</span>
                  {hasFinal && <StatusPill status={selectedJob.status} />}
                </div>

                {hasFinal ? (
                  <>
                    <div className="video-frame">
                      <video
                        key={`${selectedJob.id}-${selectedJob.rendered_at || selectedJob.updated_at}`}
                        controls
                        playsInline
                        preload="metadata"
                        src={`/api/jobs/${encodeURIComponent(selectedJob.id)}/video?v=${encodeURIComponent(selectedJob.updated_at || '')}`}
                      />
                    </div>
                    <div className="preview-meta">
                      <span><Icon name="cpu" size={13} /> {selectedJob.render_encoder || 'encoder'}</span>
                      <span>1080×1920</span>
                      <span>{selectedJob.edit_mute_audio ? 'audio dibisukan' : 'audio asli dipertahankan'}</span>
                      {selectedJob.edit_trim_start ? <span>trim {selectedJob.edit_trim_start}-{selectedJob.edit_trim_end ?? 'akhir'} dtk</span> : null}
                    </div>
                    <div className="path-box">
                      <span>final/ready_to_upload.mp4</span>
                      <code>{selectedJob.final_video_path}</code>
                    </div>
                    <p className="hint">
                      Diputar langsung dari backend lokal (<code>GET /api/jobs/:id/video</code>, Range 206 didukung).
                      {selectedJob.status === 'EDITED' && ' Job sudah siap dipindahkan ke antrean Publish.'}
                    </p>
                    {selectedJob.status === 'EDITED' && (
                      <button type="button" className="btn btn-secondary btn-block" onClick={() => onNavigate('publish')}>
                        Buka Publish &amp; Scheduler <Icon name="arrowRight" size={15} />
                      </button>
                    )}
                  </>
                ) : (
                  <div className="preview-empty">
                    <span className="empty-icon"><Icon name="eye" size={24} /></span>
                    <p><strong>Belum ada video final.</strong></p>
                    <span>Klik <strong>Edit / Render Video Final</strong> atau <strong>Edit Otomatis (Metadata + Video)</strong>. Hasil <code>final/ready_to_upload.mp4</code> akan tampil dan bisa diputar di sini.</span>
                  </div>
                )}
              </div>
            </aside>
          </div>
        </section>
      ) : (
        queueJobs.length > 0 && (
          <section className="panel">
            <div className="empty-state compact">
              <span className="empty-icon"><Icon name="eye" size={22} /></span>
              <h4>Pilih salah satu video di atas.</h4>
              <p>Workspace preview video sumber, editor metadata AI per platform, trim/mute, dan preview video final akan muncul di sini.</p>
            </div>
          </section>
        )
      )}
    </div>
  );
}
