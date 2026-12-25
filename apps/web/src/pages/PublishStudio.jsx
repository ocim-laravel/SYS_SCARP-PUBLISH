import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { copyText } from '../lib/clipboard.js';
import {
  FALLBACK_PLATFORMS,
  buildContentPackage,
  formatDate,
  formatDuration,
  formatRelative,
  platformLabel,
  platformsLabel
} from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { StatusPill } from '../components/StatusPill.jsx';

function initialPlatforms(job, platforms, defaultPlatforms) {
  const valid = new Set(platforms.map((item) => item.id));
  const fromJob = Array.isArray(job.target_platforms) ? job.target_platforms.filter((id) => valid.has(id)) : [];
  if (fromJob.length) return fromJob;
  const fallback = defaultPlatforms.filter((id) => valid.has(id));
  return fallback.length ? fallback : platforms.slice(0, 3).map((item) => item.id);
}

function scheduleModeLabel(job) {
  if (job.schedule_mode === 'catch-up') {
    return job.schedule_gap_minutes ? `Catch-up · jeda ${job.schedule_gap_minutes} mnt` : 'Catch-up';
  }
  if (job.schedule_mode === 'manual') return 'Jadwal manual';
  if (job.schedule_mode === 'legacy-plan') return 'Jadwal lama (plan)';
  return 'Jam tayang pilihan';
}

function PublishCard({ job, mode, platforms, defaultPlatforms, onChanged, notify }) {
  const [selected, setSelected] = useState(() => initialPlatforms(job, platforms, defaultPlatforms));
  const [scheduleAt, setScheduleAt] = useState('');
  const [publishUrl, setPublishUrl] = useState('');
  const [videoId, setVideoId] = useState('');
  const [busy, setBusy] = useState(null);
  const [cardError, setCardError] = useState('');

  const busyNow = Boolean(busy);
  const metadataItems = selected
    .map((id) => ({ id, label: platformLabel(id, platforms), data: job.platform_metadata?.[id] }))
    .filter((item) => item.data && (item.data.title || item.data.description));

  function togglePlatform(id) {
    setCardError('');
    setSelected((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]));
  }

  function validateSelected() {
    if (!selected.length) {
      setCardError('Pilih minimal satu platform target sebelum menjadwalkan atau menandai Posted.');
      return false;
    }
    return true;
  }

  async function handleCopyPackage() {
    if (busyNow) return;
    setBusy('copy');
    setCardError('');
    try {
      const packageText = buildContentPackage(job, selected);
      const copied = await copyText(packageText);
      let folderError = '';
      try {
        await api.post(`/publish/${job.id}/open-folder`, {});
      } catch (error) {
        folderError = error.message;
      }

      if (copied && !folderError) {
        notify(`Paket konten disalin & folder final dibuka: ${job.title || 'job'}.`, 'success');
      } else if (copied && folderError) {
        notify(`Paket konten disalin, tetapi folder gagal dibuka otomatis: ${folderError}`, 'info');
      } else if (!copied && !folderError) {
        notify('Folder final dibuka, tetapi penyalinan clipboard ditolak browser. Gunakan tombol Salin lagi.', 'info');
      } else {
        setCardError(`Gagal menyalin paket konten & membuka folder: ${folderError}`);
        notify('Gagal menyalin paket konten. Periksa izin clipboard browser.', 'error');
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenFolder() {
    if (busyNow) return;
    setBusy('folder');
    setCardError('');
    try {
      const result = await api.post(`/publish/${job.id}/open-folder`, {});
      notify(`Folder final dibuka: ${result.folder}`, 'success');
    } catch (error) {
      setCardError(error.message);
      notify(error.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleSchedule(reschedule = false) {
    if (busyNow) return;
    if (!validateSelected()) return;
    setBusy('schedule');
    setCardError('');

    let scheduleIso;
    if (scheduleAt) {
      const parsed = new Date(scheduleAt);
      if (Number.isNaN(parsed.getTime())) {
        setCardError('Waktu jadwal manual tidak valid.');
        setBusy(null);
        return;
      }
      scheduleIso = parsed.toISOString();
    }

    try {
      const result = await api.post(`/publish/${job.id}/schedule`, {
        platforms: selected,
        ...(scheduleIso ? { scheduleAt: scheduleIso } : {})
      });
      const modeLabel = result.schedule?.mode === 'catch-up'
        ? `catch-up${result.schedule.gapMinutes ? ` · jeda ${result.schedule.gapMinutes} mnt` : ''}`
        : result.schedule?.mode === 'manual' ? 'jadwal manual' : 'jam tayang';
      notify(`${reschedule ? 'Dijadwalkan ulang' : 'Dijadwalkan'}: ${formatDate(result.job.schedule_at)} (${modeLabel}) — ${job.title || 'job'}.`, 'success');
      setScheduleAt('');
      await onChanged();
    } catch (error) {
      setCardError(error.message);
      notify(error.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleMarkPosted() {
    if (busyNow) return;
    if (!validateSelected()) return;
    setBusy('posted');
    setCardError('');
    try {
      const result = await api.post(`/publish/${job.id}/mark-posted`, {
        platforms: selected,
        ...(publishUrl.trim() ? { publishUrl: publishUrl.trim() } : {}),
        ...(videoId.trim() ? { platformVideoId: videoId.trim() } : {})
      });
      notify(`Ditandai Posted: ${result.job.title || 'job'} (${selected.map((id) => platformLabel(id, platforms)).join(', ')}).`, 'success');
      await onChanged();
    } catch (error) {
      setCardError(error.message);
      notify(error.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  const scheduleField = (
    <label className="field schedule-field">
      <span className="field-label">
        Jadwal manual <span className="optional">opsional · kosongkan = otomatis dari config/schedule.json</span>
      </span>
      <div className="input-shell input-shell-sm">
        <Icon name="clock" size={15} />
        <input
          type="datetime-local"
          value={scheduleAt}
          onChange={(event) => setScheduleAt(event.target.value)}
          disabled={busyNow}
        />
      </div>
    </label>
  );

  return (
    <article className={`publish-card publish-${mode}`}>
      <div className="publish-card-head">
        <div className="publish-title-wrap">
          <div className="publish-title-line">
            <StatusPill status={job.status} />
            <span className="platform-badge"><Icon name="globe" size={14} /> {job.source_platform || 'video'}</span>
          </div>
          <h4>{job.title || 'Tanpa judul'}</h4>
          <p className="job-card-meta">
            {formatDuration(job.duration_seconds)} · render {job.render_encoder || '—'} · {formatDate(job.rendered_at || job.updated_at)}
          </p>
        </div>

        {mode === 'scheduled' && (
          <div className="schedule-chip">
            <span className="schedule-chip-icon"><Icon name="calendar" size={18} /></span>
            <div>
              <span>Jadwal tayang</span>
              <strong>{formatDate(job.schedule_at)}</strong>
              <small>{formatRelative(job.schedule_at)} · {scheduleModeLabel(job)}</small>
            </div>
          </div>
        )}
      </div>

      <div className="path-box">
        <span>File final (Drive D)</span>
        <code>{job.final_video_path || 'final/ready_to_upload.mp4'}</code>
      </div>

      {metadataItems.length > 0 ? (
        <details className="post-details">
          <summary>
            <Icon name="sparkles" size={14} /> Metadata AI per platform <span className="optional">{metadataItems.length} platform siap tempel</span>
          </summary>
          <div className="metadata-preview-list">
            {metadataItems.map(({ id, label, data }) => (
              <article key={id} className="meta-preview-item">
                <strong>{label}</strong>
                <p><b>Judul:</b> {data.title || '—'}</p>
                <p><b>Deskripsi:</b> {data.description || '—'}</p>
                <p><b>Hashtags:</b> {(data.hashtags || []).join(' ') || '—'}</p>
                {data.meta?.posting_tip ? <p><b>Tips posting:</b> {data.meta.posting_tip}</p> : null}
              </article>
            ))}
          </div>
        </details>
      ) : (
        <p className="hint">
          <Icon name="info" size={13} /> Belum ada metadata AI per platform untuk job ini — buat dulu di <strong>Edit Video Studio</strong> sebelum menyalin paket konten.
        </p>
      )}

      <fieldset className="platform-picker">
        <legend>Target platform <span className="optional">centang sesuai kebutuhan upload</span></legend>
        <div className="platform-grid">
          {platforms.map((platform) => {
            const checked = selected.includes(platform.id);
            return (
              <label key={platform.id} className={`platform-option ${checked ? 'checked' : ''}`}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => togglePlatform(platform.id)}
                  disabled={busyNow}
                />
                <span className="platform-check-ui"><Icon name="check" size={13} /></span>
                <span>{platform.label}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {mode === 'ready' ? (
        <div className="schedule-row">
          {scheduleField}
          <button
            type="button"
            className="btn btn-primary schedule-btn"
            onClick={() => handleSchedule(false)}
            disabled={busyNow}
          >
            {busy === 'schedule' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="calendar" size={16} />}
            {busy === 'schedule' ? 'Menjadwalkan...' : 'Jadwalkan'}
          </button>
        </div>
      ) : (
        <details className="reschedule-details">
          <summary><Icon name="clock" size={14} /> Ubah jadwal tayang</summary>
          <div className="schedule-row">
            {scheduleField}
            <button
              type="button"
              className="btn btn-secondary schedule-btn"
              onClick={() => handleSchedule(true)}
              disabled={busyNow}
            >
              {busy === 'schedule' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="calendar" size={16} />}
              {busy === 'schedule' ? 'Menyimpan...' : 'Jadwalkan Ulang'}
            </button>
          </div>
        </details>
      )}

      <details className="post-details">
        <summary><Icon name="link" size={14} /> URL publikasi &amp; ID video <span className="optional">opsional untuk Tandai Posted</span></summary>
        <div className="details-grid">
          <label className="field">
            <span className="field-label">URL video yang sudah diunggah</span>
            <div className="input-shell input-shell-sm">
              <Icon name="link" size={15} />
              <input
                type="url"
                value={publishUrl}
                onChange={(event) => setPublishUrl(event.target.value)}
                placeholder="https://www.tiktok.com/@akun/video/..."
                disabled={busyNow}
              />
            </div>
          </label>
          <label className="field">
            <span className="field-label">ID video platform</span>
            <div className="input-shell input-shell-sm">
              <Icon name="film" size={15} />
              <input
                type="text"
                value={videoId}
                onChange={(event) => setVideoId(event.target.value)}
                placeholder="mis. 1234567890"
                disabled={busyNow}
              />
            </div>
          </label>
        </div>
      </details>

      <div className="publish-actions">
        <button type="button" className="btn btn-secondary" onClick={handleCopyPackage} disabled={busyNow}>
          {busy === 'copy' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="clipboard" size={16} />}
          {busy === 'copy' ? 'Menyalin & membuka folder...' : 'Salin Paket Konten (1-Klik)'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={handleOpenFolder} disabled={busyNow}>
          {busy === 'folder' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="folderOpen" size={16} />}
          Buka Folder
        </button>
        <button type="button" className="btn btn-success" onClick={handleMarkPosted} disabled={busyNow}>
          {busy === 'posted' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="send" size={16} />}
          {busy === 'posted' ? 'Menandai...' : 'Tandai Posted'}
        </button>
      </div>

      {cardError && (
        <div className="inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{cardError}</span>
        </div>
      )}

      <p className="hint publish-hint">
        <Icon name="info" size={13} /> <strong>Salin Paket Konten</strong> menyalin metadata AI per platform target (judul, deskripsi, hashtag, keywords, meta) ke clipboard dan langsung membuka folder
        <code>final/ready_to_upload.mp4</code> di Explorer. <strong>Jadwalkan / Tandai Posted</strong> memperbarui <code>queue.db.json</code> + Google Sheets.
      </p>
    </article>
  );
}

export function PublishStudio({ refreshTick, onRefresh, notify, onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await api.get('/publish/ready');
      setData(response);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshTick]);

  const platforms = useMemo(() => {
    const list = Array.isArray(data?.platforms) && data.platforms.length ? data.platforms : FALLBACK_PLATFORMS;
    return list;
  }, [data]);

  const config = data?.config || null;
  const defaultPlatforms = config?.defaultPlatforms?.length ? config.defaultPlatforms : platforms.slice(0, 3).map((item) => item.id);
  const ready = data?.ready || [];
  const scheduled = data?.scheduled || [];
  const posted = data?.posted || [];
  const counts = data?.counts || { ready: ready.length, scheduled: scheduled.length, posted: posted.length };
  const catchUp = config?.catchUp;

  const reloadAll = useCallback(async () => {
    await Promise.all([load(), onRefresh?.()]);
  }, [load, onRefresh]);

  return (
    <div className="stack">
      {error && (
        <div className="inline-error" role="alert">
          <Icon name="alert" size={17} />
          <span>{error}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => load()}>Coba lagi</button>
        </div>
      )}

      <section className="stats-row">
        <div className="stat-card">
          <span className="stat-icon amber"><Icon name="film" size={19} /></span>
          <div><p>Siap Tayang (EDITED)</p><strong>{counts.ready}</strong></div>
        </div>
        <div className="stat-card">
          <span className="stat-icon violet"><Icon name="calendar" size={19} /></span>
          <div><p>Terjadwal (SCHEDULED)</p><strong>{counts.scheduled}</strong></div>
        </div>
        <div className="stat-card">
          <span className="stat-icon green"><Icon name="check" size={19} /></span>
          <div><p>Sudah Posted</p><strong>{counts.posted}</strong></div>
        </div>
      </section>

      {config && (
        <section className="panel scheduler-info">
          <div className="scheduler-info-head">
            <span className="scheduler-info-icon"><Icon name="calendar" size={20} /></span>
            <div>
              <h3>Aturan Jadwal Otomatis</h3>
              <p className="muted small">
                Sumber <code>config/schedule.json</code> · zona waktu {config.timezone} · antrean <code>queue.db.json</code>
                {' · '}{data?.sheets?.configured ? 'sinkron Google Sheets' : 'Sheets fallback lokal'}
              </p>
            </div>
          </div>
          <div className="chip-row">
            <span className={`info-chip ${config.enabled ? 'ok' : 'warn'}`}>
              <Icon name="clock" size={14} /> Jam tayang: {config.timeSlots?.join(' · ') || '—'}
            </span>
            {catchUp && (
              <>
                <span className={`info-chip ${catchUp.enabled ? 'ok' : 'warn'}`}>
                  <Icon name="shield" size={14} /> Catch-up {catchUp.enabled ? 'aktif' : 'nonaktif'} · jeda {catchUp.minGapMinutes}–{catchUp.maxGapMinutes} menit · maks {catchUp.maxItemsPerWindow} item
                </span>
                <span className="info-chip">
                  <Icon name="clock" size={14} /> Mulai +{catchUp.startDelayMinutes} mnt · dipicu bila slot &gt; {catchUp.triggerIfNextSlotFartherThanMinutes} mnt
                </span>
              </>
            )}
            <span className="info-chip"><Icon name="layers" size={14} /> Hari aktif: {config.activeDays?.join(', ') || '—'}</span>
            <span className="info-chip danger-soft"><Icon name="upload" size={14} /> Upload tetap manual (keranjang kuning)</span>
          </div>
          <p className="hint">
            Kosongkan input jadwal manual untuk memakai slot otomatis. Saat laptop baru menyala / antrean kosong dan jam tayang masih jauh,
            scheduler menjalankan <strong>catch-up anti-spam</strong>: video siap tayang diberi jeda acak {catchUp?.minGapMinutes ?? 15}–{catchUp?.maxGapMinutes ?? 30} menit
            (maks {catchUp?.maxItemsPerWindow ?? 4} item per jendela) sebelum kembali ke jam tayang pilihan.
            {data?.warnings?.length > 0 && (
              <span className="scheduler-warning"> Catatan: {data.warnings.join(' ')}</span>
            )}
          </p>
        </section>
      )}

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Modul 3 · Publish &amp; Scheduler Queue</p>
            <h2>Video siap tayang (EDITED)</h2>
            <p className="muted small">
              Salin paket konten + buka folder final untuk upload manual, pilih platform target, lalu jadwalkan atau tandai Posted.
            </p>
          </div>
          <span className="count-chip">{ready.length} siap tayang</span>
        </div>

        {loading && !data ? (
          <div className="empty-state compact">
            <Icon name="loader" size={22} className="spin" />
            <h4>Memuat antrean publish...</h4>
          </div>
        ) : ready.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><Icon name="film" size={24} /></span>
            <h4>Belum ada video berstatus EDITED.</h4>
            <p>Selesaikan produksi di Production Studio sampai render final selesai, lalu video akan muncul di sini sebagai siap tayang.</p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate?.('produce')}>
              Ke Production Studio <Icon name="arrowRight" size={15} />
            </button>
          </div>
        ) : (
          <div className="publish-grid">
            {ready.map((job) => (
              <PublishCard
                key={job.id}
                job={job}
                mode="ready"
                platforms={platforms}
                defaultPlatforms={defaultPlatforms}
                onChanged={reloadAll}
                notify={notify}
              />
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Timeline · SCHEDULED</p>
            <h3>Antrean terjadwal</h3>
            <p className="muted small">Urut dari jadwal tayang terdekat. Tandai Posted setelah video diunggah manual ke platform.</p>
          </div>
          <span className="count-chip">{scheduled.length} terjadwal</span>
        </div>

        {scheduled.length === 0 ? (
          <div className="empty-state compact">
            <span className="empty-icon"><Icon name="calendar" size={22} /></span>
            <h4>Belum ada jadwal unggah.</h4>
            <p>{ready.length > 0 ? 'Klik "Jadwalkan" pada salah satu kartu di atas (kosongkan jadwal manual untuk slot otomatis).' : 'Jadwalkan video siap tayang untuk melihat timeline di sini.'}</p>
          </div>
        ) : (
          <div className="publish-grid">
            {scheduled.map((job) => (
              <PublishCard
                key={job.id}
                job={job}
                mode="scheduled"
                platforms={platforms}
                defaultPlatforms={defaultPlatforms}
                onChanged={reloadAll}
                notify={notify}
              />
            ))}
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Riwayat · POSTED</p>
            <h3>Sudah diunggah</h3>
          </div>
          <span className="count-chip">{posted.length} posted</span>
        </div>

        {posted.length === 0 ? (
          <p className="muted small empty-inline">Belum ada video yang ditandai Posted.</p>
        ) : (
          <ul className="posted-list">
            {posted.map((job) => (
              <li key={job.id} className="posted-item">
                <span className="posted-check"><Icon name="check" size={16} /></span>
                <div className="posted-main">
                  <div className="posted-title">
                    <strong>{job.title || 'Tanpa judul'}</strong>
                    <StatusPill status={job.status} />
                  </div>
                  <p className="job-meta">
                    <Icon name="clock" size={13} /> {formatDate(job.posted_at || job.published_at || job.updated_at)}
                    {' · '}platform: {platformsLabel(job.target_platforms, platforms)}
                    {job.platform_video_id ? ` · ID ${job.platform_video_id}` : ''}
                  </p>
                </div>
                {job.publish_url ? (
                  <a className="btn btn-ghost btn-sm" href={job.publish_url} target="_blank" rel="noreferrer">
                    Buka <Icon name="external" size={14} />
                  </a>
                ) : (
                  <span className="muted small">tanpa URL</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
