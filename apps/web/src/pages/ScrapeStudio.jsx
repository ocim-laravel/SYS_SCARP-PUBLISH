import { useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { formatDate, formatCompact, formatDuration } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { StatusPill } from '../components/StatusPill.jsx';
import { ActiveTaskList, SelfProgress } from '../components/TaskProgress.jsx';
import { activeTasks } from '../lib/progress.js';

function parseUrls(text) {
  const tokens = String(text || '').split(/\s+/).map((item) => item.trim()).filter(Boolean);
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const token of tokens) {
    try {
      const parsed = new URL(token);
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol');
      if (!seen.has(parsed.href)) {
        seen.add(parsed.href);
        valid.push(token);
      }
    } catch {
      invalid.push(token);
    }
  }
  return { valid, invalid };
}

function scrapeTime(job) {
  const parsed = Date.parse(job?.downloaded_at || job?.updated_at || job?.created_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

export function ScrapeStudio({ status, jobs, events = [], onRefresh, notify, onNavigate }) {
  const [urlsText, setUrlsText] = useState('');
  const [customTitle, setCustomTitle] = useState('');
  const [cookiesPath, setCookiesPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [showAll, setShowAll] = useState(false);
  const [previewId, setPreviewId] = useState(null);

  function togglePreview(jobId) {
    setPreviewId((previous) => (previous === jobId ? null : jobId));
  }

  const caps = status?.capabilities;
  const ytdlpReady = Boolean(caps?.binaries?.ytdlp?.available);
  const sheetsReady = Boolean(caps?.sheets?.configured);

  const detected = useMemo(() => parseUrls(urlsText), [urlsText]);
  const scrapeTasks = useMemo(() => activeTasks(events, { steps: ['scrape'] }), [events]);

  const sortedJobs = useMemo(
    () => [...(jobs || [])].sort((a, b) => scrapeTime(b) - scrapeTime(a)),
    [jobs]
  );

  const statusesPresent = useMemo(() => {
    const order = ['DOWNLOADED', 'SCRIPT_READY', 'EDITED', 'SCHEDULED', 'POSTED', 'PUBLISHED', 'FAILED'];
    const found = new Set(sortedJobs.map((job) => job.status).filter(Boolean));
    return order.filter((item) => found.has(item));
  }, [sortedJobs]);

  const filteredJobs = useMemo(() => {
    const list = statusFilter === 'ALL' ? sortedJobs : sortedJobs.filter((job) => job.status === statusFilter);
    return showAll ? list : list.slice(0, 9);
  }, [sortedJobs, statusFilter, showAll]);

  const activeFilteredCount = statusFilter === 'ALL'
    ? sortedJobs.length
    : sortedJobs.filter((job) => job.status === statusFilter).length;

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setResult(null);

    if (!detected.valid.length) {
      setError('Tempel minimal satu URL video yang valid (http/https) — TikTok, IG Reels, atau YouTube Shorts.');
      return;
    }
    if (detected.invalid.length) {
      setError(`URL tidak valid: ${detected.invalid.slice(0, 3).join(', ')}${detected.invalid.length > 3 ? ` (+${detected.invalid.length - 3} lainnya)` : ''}. Perbaiki atau hapus baris tersebut.`);
      return;
    }

    setBusy(true);
    try {
      const response = await api.post('/scrape', {
        urls: detected.valid,
        customTitle: customTitle.trim() || undefined,
        cookiesPath: cookiesPath.trim() || undefined
      });
      setResult(response);

      const failedResults = (response.results || []).filter((item) => !item.ok);
      setUrlsText(failedResults.map((item) => item.url).join('\n'));
      if (!response.failed) setCustomTitle('');

      if (response.failed > 0) {
        notify(`Scrape selesai: ${response.succeeded} berhasil, ${response.failed} gagal. URL gagal masih di textarea.`, 'info');
      } else if (response.succeeded === 1) {
        notify(`Scrape selesai: ${response.jobs?.[0]?.title || 'video tersimpan'} (DOWNLOADED).`, 'success');
      } else {
        notify(`Scrape selesai: ${response.succeeded} video tersimpan di Drive D.`, 'success');
      }
      await onRefresh();
    } catch (err) {
      setError(err.message);
      notify(err.message, 'error');
      await onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const succeededItems = (result?.results || []).filter((item) => item.ok);
  const failedItems = (result?.results || []).filter((item) => !item.ok);

  function renderSourcePreview(job) {
    if (!job?.id || previewId !== job.id) return null;
    return (
      <div className="source-preview">
        <video
          key={`${job.id}-${job.updated_at || job.downloaded_at || ''}`}
          className="source-video"
          controls
          playsInline
          preload="metadata"
          src={`/api/jobs/${encodeURIComponent(job.id)}/source-video?v=${encodeURIComponent(job.updated_at || job.downloaded_at || '')}`}
        />
        <p className="hint">
          <Icon name="play" size={12} /> Memutar video sumber hasil unduhan dari Drive D (<code>GET /api/jobs/:id/source-video</code>, Range 206 didukung).
        </p>
      </div>
    );
  }

  return (
    <div className="stack">
      <section className="panel hero-panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Modul 1 · Scrape &amp; Dokumentasi</p>
            <h2>Tempel URL, unduh, dan catat otomatis.</h2>
            <p className="muted">
              Satu atau banyak URL sekaligus (satu URL per baris) dari TikTok, IG Reels, atau YouTube Shorts.
              yt-dlp menyimpan video ke <code>media/asset/sesi(DD.MM.YYYY)/&lt;nama-video&gt;/raw/</code> di Drive D,
              lalu mencatat status <code>DOWNLOADED</code> ke Google Sheets (atau fallback lokal).
            </p>
          </div>
          <span className={`status-tag ${ytdlpReady ? 'ok' : 'bad'}`}>{ytdlpReady ? 'yt-dlp siap' : 'yt-dlp tidak ditemukan'}</span>
        </div>

        {!ytdlpReady && (
          <div className="notice notice-danger">
            <Icon name="alert" size={18} />
            <div>
              <strong>yt-dlp belum terdeteksi.</strong>
              <p>Letakkan binary portable di <code>bin\yt-dlp.exe</code> lalu muat ulang halaman.</p>
            </div>
          </div>
        )}

        <form className="form scrape-form" onSubmit={handleSubmit}>
          <label className="field">
            <span className="field-label">
              URL video <span className="optional">satuan atau massal · satu URL per baris</span>
            </span>
            <textarea
              className="textarea url-textarea"
              value={urlsText}
              onChange={(event) => setUrlsText(event.target.value)}
              placeholder={'https://www.tiktok.com/@kreator/video/1234567890\nhttps://www.instagram.com/reel/ABC123/\nhttps://www.youtube.com/shorts/XYZ987'}
              rows={5}
              disabled={busy}
              spellCheck="false"
              autoComplete="off"
            />
          </label>

          <div className="detected-row">
            <span className={`info-chip ${detected.valid.length ? 'ok' : ''}`}>
              <Icon name="link" size={14} /> {detected.valid.length} URL terdeteksi
            </span>
            {detected.valid.length > 1 && (
              <span className="info-chip"><Icon name="layers" size={14} /> Mode massal · maks 2 unduhan paralel</span>
            )}
            {detected.invalid.length > 0 && (
              <span className="info-chip danger"><Icon name="alert" size={14} /> {detected.invalid.length} URL tidak valid</span>
            )}
          </div>

          <div className="form-row">
            <label className="field">
              <span className="field-label">
                Custom Title <span className="optional">opsional · penamaan folder &amp; judul</span>
              </span>
              <div className="input-shell">
                <Icon name="film" size={16} />
                <input
                  type="text"
                  value={customTitle}
                  onChange={(event) => setCustomTitle(event.target.value)}
                  placeholder="mis. Review Lampu Meja Lipat"
                  disabled={busy}
                  autoComplete="off"
                  maxLength={120}
                />
              </div>
            </label>

            <label className="field">
              <span className="field-label">
                Cookies yt-dlp <span className="optional">opsional · fallback config/cookies.txt</span>
              </span>
              <div className="input-shell">
                <Icon name="shield" size={16} />
                <input
                  type="text"
                  value={cookiesPath}
                  onChange={(event) => setCookiesPath(event.target.value)}
                  placeholder="config\cookies.txt"
                  disabled={busy}
                  autoComplete="off"
                  spellCheck="false"
                />
              </div>
            </label>
          </div>

          {busy && (
            <div className="busy-banner progress-banner" role="status">
              <div className="busy-banner-head">
                <Icon name="loader" size={16} className="spin" />
                <span>Mengunduh {detected.valid.length} URL via yt-dlp... Persentase & estimasi selesai tampil di bawah.</span>
              </div>
              {scrapeTasks.length > 0 ? (
                <ActiveTaskList tasks={scrapeTasks} />
              ) : (
                <SelfProgress
                  label={`Scrape ${detected.valid.length} URL`}
                  detail="Menyiapkan proses yt-dlp..."
                  estimatedMs={Math.max(8000, detected.valid.length * 30000)}
                />
              )}
            </div>
          )}

          {error && (
            <div className="inline-error" role="alert">
              <Icon name="alert" size={17} />
              <span>{error}</span>
            </div>
          )}

          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !ytdlpReady || !detected.valid.length}>
              {busy ? <Icon name="loader" size={17} className="spin" /> : <Icon name="download" size={17} />}
              {busy ? `Mengunduh ${detected.valid.length} URL via yt-dlp...` : 'Mulai Scrape'}
            </button>
            <span className="hint">
              Progres yt-dlp tampil langsung di <strong>Terminal Log Real-Time</strong> di bawah. Bila lebih dari 1 URL,
              Custom Title yang sama akan diberi akhiran unik otomatis per video.
            </span>
          </div>
        </form>
      </section>

      {result && (
        <section className="panel result-panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">Hasil Scrape</p>
              <h3>
                {result.succeeded} berhasil · {result.failed} gagal · total {result.total} URL
              </h3>
            </div>
            <StatusPill status="DOWNLOADED" label={`${result.succeeded} tersimpan`} />
          </div>

          {failedItems.length > 0 && (
            <div className="notice notice-warn">
              <Icon name="alert" size={17} />
              <div>
                {failedItems.map((item, index) => (
                  <p key={`${item.url}-${index}`}>
                    <strong>Gagal:</strong> {item.url} — {item.error?.message || 'tidak diketahui'}
                  </p>
                ))}
              </div>
            </div>
          )}

          {succeededItems.length > 0 && (
            <ul className="result-list">
              {succeededItems.map((item) => {
                const job = item.job || {};
                return (
                  <li key={job.id || item.url} className="result-item">
                    <span className="result-icon"><Icon name="check" size={17} /></span>
                    <div className="result-body">
                      <div className="result-title-line">
                        <strong>{job.title || 'Tanpa judul'}</strong>
                        <StatusPill status={job.status || 'DOWNLOADED'} />
                      </div>
                      <p className="job-meta">
                        {job.source_platform || 'video'} · {formatDuration(job.duration_seconds)} · {job.creator || 'kreator tidak diketahui'}
                        {item.documentation?.synced ? ' · Google Sheets tersinkron' : ' · tercatat di fallback lokal'}
                      </p>
                      <div className="path-box">
                        <span>Drive D</span>
                        <code>{job.local_path || '—'}</code>
                      </div>
                      <p className="job-path"><code>{job.relative_path || '—'}</code></p>
                      <div className="preview-toggle-row">
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => togglePreview(job.id)}>
                          <Icon name={previewId === job.id ? 'x' : 'play'} size={14} />
                          {previewId === job.id ? 'Tutup Preview' : 'Putar Video'}
                        </button>
                      </div>
                      {renderSourcePreview(job)}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {result.warnings?.length > 0 && (
            <div className="notice notice-soft">
              <Icon name="info" size={16} />
              <div>
                {result.warnings.map((warning) => <p key={warning}>{warning}</p>)}
              </div>
            </div>
          )}

          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => onNavigate('produce')}>
              Lanjut ke Edit Video Studio <Icon name="arrowRight" size={16} />
            </button>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Drive D · queue.db.json</p>
            <h3>Hasil Scrape Terbaru</h3>
            <p className="muted small">Klik <strong>Putar Video</strong> pada kartu untuk menonton hasil unduhan langsung di browser, atau lihat status, platform, dan path penyimpanan lokalnya.</p>
          </div>
          <span className="count-chip">{sortedJobs.length} job</span>
        </div>

        {sortedJobs.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><Icon name="film" size={24} /></span>
            <h4>Belum ada video yang diunduh.</h4>
            <p>Tempel URL video pertama di atas lalu klik <strong>Mulai Scrape</strong>. Hasilnya akan langsung muncul di sini.</p>
          </div>
        ) : (
          <>
            <div className="chip-row filter-row">
              <button type="button" className={`filter-chip ${statusFilter === 'ALL' ? 'active' : ''}`} onClick={() => setStatusFilter('ALL')}>
                Semua <span>{sortedJobs.length}</span>
              </button>
              {statusesPresent.map((statusKey) => (
                <button
                  type="button"
                  key={statusKey}
                  className={`filter-chip ${statusFilter === statusKey ? 'active' : ''}`}
                  onClick={() => setStatusFilter(statusKey)}
                >
                  {statusKey} <span>{sortedJobs.filter((job) => job.status === statusKey).length}</span>
                </button>
              ))}
            </div>

            <div className="card-grid job-card-grid">
              {filteredJobs.map((job) => (
                <article key={job.id} className={`job-card status-border-${String(job.status || '').toLowerCase()}`}>
                  <div className="job-card-top">
                    <span className="platform-badge"><Icon name="globe" size={14} /> {job.source_platform || 'video'}</span>
                    <StatusPill status={job.status} />
                  </div>
                  <h4 className="job-card-title">{job.title || job.custom_title || 'Tanpa judul'}</h4>
                  <p className="job-card-meta">
                    {formatDuration(job.duration_seconds)} · {formatDate(job.downloaded_at || job.updated_at)}
                    {job.creator ? ` · ${job.creator}` : ''}
                  </p>
                  {(job.views || job.likes) ? (
                    <p className="job-card-stats">
                      <span><Icon name="eye" size={13} /> {formatCompact(job.views)} views</span>
                      <span>{formatCompact(job.likes)} likes</span>
                    </p>
                  ) : null}
                  <div className="path-box">
                    <span>Path lokal (Drive D)</span>
                    <code>{job.local_path || '—'}</code>
                  </div>
                  {job.relative_path && (
                    <p className="job-path"><code>{job.relative_path}</code></p>
                  )}
                  {job.id && job.local_path && (
                    <div className="preview-toggle-row">
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => togglePreview(job.id)}>
                        <Icon name={previewId === job.id ? 'x' : 'play'} size={14} />
                        {previewId === job.id ? 'Tutup Preview' : 'Putar Video'}
                      </button>
                    </div>
                  )}
                  {renderSourcePreview(job)}
                  {job.status === 'FAILED' && job.last_error && <p className="error-text">{job.last_error}</p>}
                </article>
              ))}
            </div>

            {activeFilteredCount > 9 && (
              <div className="form-actions center-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAll((value) => !value)}>
                  {showAll ? 'Tampilkan lebih sedikit' : `Tampilkan semua (${activeFilteredCount})`}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      <section className="panel info-strip">
        <div className="info-strip-grid">
          <div><span>yt-dlp</span><strong>{caps?.binaries?.ytdlp?.available ? 'tersedia (bin/yt-dlp.exe)' : 'tidak ditemukan'}</strong></div>
          <div><span>Google Sheets</span><strong>{sheetsReady ? 'aktif — tab ScrapeDocumentation & ContentQueue' : 'mode fallback lokal (data/state/sheets_fallback.json)'}</strong></div>
          <div><span>Unduhan paralel</span><strong>maks {caps?.maxConcurrentScrapes ?? 2} · retry jaringan maks {caps?.ytdlpMaxRetries ?? 2}x</strong></div>
          <div><span>Folder media</span><strong>media/asset → Drive D</strong></div>
        </div>
      </section>
    </div>
  );
}
