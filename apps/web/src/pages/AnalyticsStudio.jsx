import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import {
  FALLBACK_PLATFORMS,
  formatCompact,
  formatDate,
  formatRelative,
  platformsLabel
} from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { StatusPill } from '../components/StatusPill.jsx';

const MILESTONE_META = [
  { key: 'h1', label: 'H+1' },
  { key: 'h3', label: 'H+3' },
  { key: 'h7', label: 'H+7' }
];

const MILESTONE_LABELS = { h1: 'H+1', h3: 'H+3', h7: 'H+7' };

const PERF_OPTIONS = [
  { value: '', label: 'Otomatis (hitung dari ambang)' },
  { value: 'WINNER', label: 'WINNER — performa tinggi' },
  { value: 'AVERAGE', label: 'AVERAGE — performa sedang' },
  { value: 'FLOP', label: 'FLOP — performa rendah' }
];

const PERF_CLASS = { WINNER: 'perf-winner', AVERAGE: 'perf-average', FLOP: 'perf-flop' };

function defaultMilestone(job) {
  const schedule = job?.schedule;
  if (Array.isArray(schedule?.due_now) && schedule.due_now.length) return schedule.due_now[0];
  if (schedule?.latest_evaluation?.key) return schedule.latest_evaluation.key;
  const done = MILESTONE_META
    .map((item) => item.key)
    .filter((key) => job?.evaluation?.[key]?.checked_at);
  return done.length ? done[done.length - 1] : 'h1';
}

function initialForm(job, milestone) {
  const entry = job?.evaluation?.[milestone];
  if (!entry?.checked_at) {
    return { views: '', likes: '', comments: '', clicks: '', status_performa: '', note: '' };
  }
  return {
    views: String(entry.views ?? ''),
    likes: String(entry.likes ?? ''),
    comments: String(entry.comments ?? ''),
    clicks: String(entry.clicks ?? ''),
    status_performa: entry.status_performa || '',
    note: entry.note || ''
  };
}

function formFromEvaluation(evaluation) {
  return {
    views: String(evaluation?.views ?? ''),
    likes: String(evaluation?.likes ?? ''),
    comments: String(evaluation?.comments ?? ''),
    clicks: String(evaluation?.clicks ?? ''),
    status_performa: evaluation?.status_performa || '',
    note: evaluation?.note || ''
  };
}

function ReviewCard({ job, thresholds, onChanged, notify }) {
  const schedule = job.schedule || {};
  const [milestone, setMilestone] = useState(() => defaultMilestone(job));
  const [form, setForm] = useState(() => initialForm(job, defaultMilestone(job)));
  const [busy, setBusy] = useState(null);
  const [cardError, setCardError] = useState('');

  const busyNow = Boolean(busy);
  const latest = schedule.latest_evaluation;

  function changeMilestone(nextKey) {
    setMilestone(nextKey);
    setForm(initialForm(job, nextKey));
    setCardError('');
  }

  function updateField(field, value) {
    setForm((previous) => ({ ...previous, [field]: value }));
  }

  function buildPayload() {
    const payload = {
      milestone,
      views: form.views === '' ? 0 : Number(form.views),
      likes: form.likes === '' ? 0 : Number(form.likes),
      comments: form.comments === '' ? 0 : Number(form.comments),
      clicks: form.clicks === '' ? 0 : Number(form.clicks),
      note: form.note.trim()
    };
    if (form.status_performa) payload.status_performa = form.status_performa;
    return payload;
  }

  function validateMetrics() {
    const hasAny = ['views', 'likes', 'comments', 'clicks'].some((field) => String(form[field]).trim() !== '');
    if (!hasAny) {
      setCardError('Isi minimal satu metrik performa (views, likes, comments, atau clicks).');
      return false;
    }
    return true;
  }

  async function handleSave() {
    if (busyNow || !validateMetrics()) return;
    setBusy('save');
    setCardError('');
    try {
      const result = await api.post(`/analytics/${job.id}/evaluate`, buildPayload());
      setForm(formFromEvaluation(result.evaluation));
      notify(
        `Evaluasi ${MILESTONE_LABELS[milestone]} tersimpan: ${result.evaluation?.status_performa || '—'} — ${job.title || 'job'}.`,
        'success'
      );
      await onChanged();
    } catch (error) {
      setCardError(error.message);
      notify(error.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleMarkWinning() {
    if (busyNow || !validateMetrics()) return;
    setBusy('winning');
    setCardError('');
    try {
      const saved = await api.post(`/analytics/${job.id}/evaluate`, buildPayload());
      setForm(formFromEvaluation(saved.evaluation));
      const result = await api.post(`/analytics/${job.id}/mark-winning`, { milestone });
      notify(
        `Winning hook dipelajari: pola ${result.hook?.hook_pattern || 'hook'} (${result.winningHooksCount} referensi aktif untuk Gemini).`,
        'success'
      );
      await onChanged();
    } catch (error) {
      setCardError(error.message);
      notify(error.message, 'error');
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className={`review-card ${schedule.due_now?.length ? 'review-due' : schedule.entered ? 'review-active' : 'review-upcoming'}`}>
      <div className="review-head">
        <div className="review-title-wrap">
          <div className="publish-title-line">
            <StatusPill status={job.status} />
            <span className="platform-badge"><Icon name="globe" size={14} /> {job.source_platform || 'video'}</span>
            {latest?.status_performa && (
              <span className={`perf-pill ${PERF_CLASS[latest.status_performa] || 'perf-average'}`}>
                <Icon name="trendingUp" size={12} /> {latest.status_performa}
              </span>
            )}
            {job.winning_hook_id && (
              <span className="perf-pill perf-winner"><Icon name="trophy" size={12} /> Winning Hook</span>
            )}
          </div>
          <h4>{job.title || 'Tanpa judul'}</h4>
          <p className="job-card-meta">
            <Icon name="clock" size={13} /> tayang {formatDate(job.posted_at || job.published_at || job.updated_at)}
            {' · '}{schedule.elapsed_days ?? 0} hari berlalu
            {' · '}platform: {platformsLabel(job.target_platforms, FALLBACK_PLATFORMS)}
          </p>
        </div>
        {job.publish_url && (
          <a className="btn btn-ghost btn-sm" href={job.publish_url} target="_blank" rel="noreferrer">
            Buka <Icon name="external" size={14} />
          </a>
        )}
      </div>

      <div className="milestone-row" role="group" aria-label="Pilih milestone evaluasi">
        {(schedule.milestones || MILESTONE_META.map((item) => ({ ...item, state: 'upcoming', due_at: null }))).map((item) => {
          const entry = job.evaluation?.[item.key];
          const stateLabel = item.state === 'done'
            ? `${entry?.status_performa || 'Selesai'} · ${formatCompact(entry?.views)} views`
            : item.state === 'due'
              ? 'Jatuh tempo — isi sekarang'
              : `Terjadwal ${formatRelative(item.due_at)}`;
          return (
            <button
              type="button"
              key={item.key}
              className={`milestone-chip ms-${item.state} ${milestone === item.key ? 'selected' : ''}`}
              onClick={() => changeMilestone(item.key)}
              disabled={busyNow}
            >
              <strong><Icon name={item.state === 'done' ? 'check' : item.state === 'due' ? 'alert' : 'clock'} size={13} /> {item.label}</strong>
              <span>{stateLabel}</span>
            </button>
          );
        })}
      </div>

      <div className="review-form">
        <div className="metric-grid">
          <label className="field">
            <span className="field-label">Views</span>
            <div className="input-shell input-shell-sm">
              <Icon name="eye" size={15} />
              <input
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                placeholder="0"
                value={form.views}
                onChange={(event) => updateField('views', event.target.value)}
                disabled={busyNow}
              />
            </div>
          </label>
          <label className="field">
            <span className="field-label">Likes</span>
            <div className="input-shell input-shell-sm">
              <Icon name="check" size={15} />
              <input
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                placeholder="0"
                value={form.likes}
                onChange={(event) => updateField('likes', event.target.value)}
                disabled={busyNow}
              />
            </div>
          </label>
          <label className="field">
            <span className="field-label">Comments</span>
            <div className="input-shell input-shell-sm">
              <Icon name="activity" size={15} />
              <input
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                placeholder="0"
                value={form.comments}
                onChange={(event) => updateField('comments', event.target.value)}
                disabled={busyNow}
              />
            </div>
          </label>
          <label className="field">
            <span className="field-label">Clicks</span>
            <div className="input-shell input-shell-sm">
              <Icon name="link" size={15} />
              <input
                type="number"
                min="0"
                step="1"
                inputMode="numeric"
                placeholder="0"
                value={form.clicks}
                onChange={(event) => updateField('clicks', event.target.value)}
                disabled={busyNow}
              />
            </div>
          </label>
        </div>

        <div className="form-row">
          <label className="field">
            <span className="field-label">status_performa</span>
            <select
              className="select-input"
              value={form.status_performa}
              onChange={(event) => updateField('status_performa', event.target.value)}
              disabled={busyNow}
            >
              {PERF_OPTIONS.map((option) => (
                <option key={option.value || 'auto'} value={option.value}>{option.label}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Catatan <span className="optional">opsional</span></span>
            <div className="input-shell input-shell-sm">
              <Icon name="info" size={15} />
              <input
                type="text"
                placeholder="mis. hook A/B, jam posting, komentar dominan"
                value={form.note}
                onChange={(event) => updateField('note', event.target.value)}
                disabled={busyNow}
                maxLength={500}
              />
            </div>
          </label>
        </div>

        <p className="hint">
          Ambang otomatis: <strong>WINNER</strong> ≥ {formatCompact(thresholds.winnerMinViews)} views atau ≥ {thresholds.winnerMinClicks} klik ·{' '}
          <strong>AVERAGE</strong> ≥ {formatCompact(thresholds.averageMinViews)} views atau ≥ {thresholds.averageMinClicks} klik · di bawahnya <strong>FLOP</strong>.
          Memilih status manual akan mengunci status tersebut.
        </p>
      </div>

      <div className="publish-actions">
        <button type="button" className="btn btn-primary" onClick={handleSave} disabled={busyNow}>
          {busy === 'save' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="save" size={16} />}
          {busy === 'save' ? 'Menyimpan...' : `Simpan Evaluasi ${MILESTONE_LABELS[milestone]}`}
        </button>
        <button type="button" className="btn btn-success" onClick={handleMarkWinning} disabled={busyNow}>
          {busy === 'winning' ? <Icon name="loader" size={16} className="spin" /> : <Icon name="trophy" size={16} />}
          {busy === 'winning' ? 'Mengekstrak pola hook...' : 'Jadikan Referensi Winning Hook'}
        </button>
      </div>

      {cardError && (
        <div className="inline-error" role="alert">
          <Icon name="alert" size={16} />
          <span>{cardError}</span>
        </div>
      )}

      <p className="hint">
        <Icon name="info" size={13} /> Video pemenang diekstrak pola hook &amp; struktur naskahnya ke <code>data/state/winning_hooks.json</code>,
        lalu otomatis dipelajari Gemini setiap kali membuat naskah baru di Production Studio.
        {job.winning_hook_id ? ' Video ini sudah menjadi referensi aktif.' : ''}
      </p>
    </article>
  );
}

function WinningHookCard({ hook, removing, onRemove }) {
  return (
    <article className="hook-card">
      <div className="hook-head">
        <div className="review-title-wrap">
          <div className="publish-title-line">
            <span className="perf-pill perf-winner"><Icon name="trophy" size={12} /> {MILESTONE_LABELS[hook.milestone] || 'H+1'} · WINNER</span>
            <span className="platform-badge"><Icon name="globe" size={14} /> {hook.platform || 'video'}</span>
          </div>
          <h4>{hook.title || 'Tanpa judul'}</h4>
          <p className="job-card-meta">
            Diperbarui {formatDate(hook.updated_at)} · {formatCompact(hook.metrics?.views)} views · {formatCompact(hook.metrics?.likes)} likes ·{' '}
            {formatCompact(hook.metrics?.comments)} komentar · {formatCompact(hook.metrics?.clicks)} klik
          </p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onRemove(hook)} disabled={removing}>
          {removing ? <Icon name="loader" size={14} className="spin" /> : <Icon name="trash" size={14} />}
          Hapus
        </button>
      </div>

      <blockquote className="hook-quote">“{hook.hook || '(hook tidak tersedia)'}”</blockquote>

      <div className="chip-row">
        <span className="info-chip ok"><Icon name="sparkles" size={14} /> Pola: {hook.hook_pattern || '—'}</span>
        {(hook.hook_tags || []).map((tag) => (
          <span key={tag} className="info-chip">#{tag}</span>
        ))}
        <span className="info-chip"><Icon name="layers" size={14} /> {hook.structure_summary || 'Hook → Isi → CTA'}</span>
      </div>

      <details className="post-details hook-details">
        <summary><Icon name="eye" size={14} /> Lihat struktur naskah &amp; contoh</summary>
        <div className="hook-detail-body">
          <ol className="hook-beats">
            {(hook.structure || []).map((beat, index) => (
              <li key={`${beat.role || 'beat'}-${index}`}>
                <strong>{beat.label || beat.role}</strong>
                <span>{beat.text}</span>
              </li>
            ))}
          </ol>
          <p className="hint">
            Sumber ekstraksi: {hook.script_source === 'naskah'
              ? 'naskah Production Studio'
              : hook.script_source === 'caption_sumber'
                ? 'caption video sumber'
                : 'judul video'} · job <code>{String(hook.job_id || '').slice(0, 8)}</code>
          </p>
        </div>
      </details>
    </article>
  );
}

export function AnalyticsStudio({ refreshTick, onRefresh, notify, onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('in-window');
  const [removingId, setRemovingId] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await api.get('/analytics');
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

  const reloadAll = useCallback(async () => {
    await Promise.all([load(), onRefresh?.()]);
  }, [load, onRefresh]);

  const queue = data?.queue || [];
  const counts = data?.counts || { posted: 0, inWindow: 0, due: 0, reviewed: 0, winningHooks: 0 };
  const winningHooks = data?.winningHooks || [];
  const thresholds = data?.config?.thresholds || {
    winnerMinViews: 50000,
    averageMinViews: 5000,
    winnerMinClicks: 1000,
    averageMinClicks: 100
  };

  const filtered = useMemo(() => queue.filter((job) => {
    if (filter === 'all') return true;
    if (filter === 'due') return Boolean(job.schedule?.due_now?.length);
    if (filter === 'reviewed') return Boolean(job.schedule?.latest_evaluation);
    return Boolean(job.schedule?.entered);
  }), [queue, filter]);

  const filterChips = [
    { id: 'in-window', label: 'Masuk jadwal cek', count: counts.inWindow },
    { id: 'due', label: 'Jatuh tempo', count: counts.due },
    { id: 'reviewed', label: 'Sudah dievaluasi', count: counts.reviewed },
    { id: 'all', label: 'Semua POSTED', count: counts.posted }
  ];

  async function handleRemoveHook(hook) {
    if (removingId) return;
    setRemovingId(hook.id);
    try {
      const result = await api.del(`/analytics/winning-hooks/${encodeURIComponent(hook.id)}`);
      notify(`Referensi winning hook dihapus: ${hook.title || hook.id} (sisa ${result.winningHooksCount}).`, 'success');
      await reloadAll();
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setRemovingId('');
    }
  }

  return (
    <div className="stack">
      {error && (
        <div className="inline-error" role="alert">
          <Icon name="alert" size={17} />
          <span>{error}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => load()}>Coba lagi</button>
        </div>
      )}

      <section className="analytics-stats">
        <div className="stat-card">
          <span className="stat-icon blue"><Icon name="send" size={19} /></span>
          <div><p>Video Posted</p><strong>{counts.posted}</strong></div>
        </div>
        <div className="stat-card">
          <span className="stat-icon amber"><Icon name="alert" size={19} /></span>
          <div><p>Jatuh Tempo Review</p><strong>{counts.due}</strong></div>
        </div>
        <div className="stat-card">
          <span className="stat-icon green"><Icon name="trendingUp" size={19} /></span>
          <div><p>Sudah Dievaluasi</p><strong>{counts.reviewed}</strong></div>
        </div>
        <div className="stat-card">
          <span className="stat-icon violet"><Icon name="trophy" size={19} /></span>
          <div><p>Winning Hooks Aktif</p><strong>{counts.winningHooks ?? winningHooks.length}</strong></div>
        </div>
      </section>

      <section className="panel analytics-info">
        <div className="scheduler-info-head">
          <span className="analytics-info-icon"><Icon name="activity" size={20} /></span>
          <div>
            <h3>Review Loop H+1 · H+3 · H+7</h3>
            <p className="muted small">
              Video <code>POSTED</code> dijadwalkan cek performa 1, 3, dan 7 hari setelah tayang. Data tersimpan di{' '}
              <code>queue.db.json</code> dan tab Google Sheets <code>PerformanceReview</code>
              {data?.sheets?.configured ? '' : ' (fallback lokal data/state/performance_fallback.json)'}.
            </p>
          </div>
        </div>
        <div className="chip-row">
          <span className="info-chip"><Icon name="clock" size={14} /> H+1 = +1 hari · H+3 = +3 hari · H+7 = +7 hari</span>
          <span className="info-chip ok"><Icon name="eye" size={14} /> Metrik: views · likes · comments · clicks</span>
          <span className="info-chip"><Icon name="trendingUp" size={14} /> status_performa: WINNER · AVERAGE · FLOP</span>
          <span className="info-chip warn"><Icon name="sparkles" size={14} /> Winning hooks → dipelajari Gemini otomatis</span>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Bagian 5 · Analytics &amp; Review Loop</p>
            <h2>Antrean evaluasi video POSTED</h2>
            <p className="muted small">
              Pilih milestone H+1/H+3/H+7 pada tiap kartu, isi angka performa terbaru, simpan evaluasi, atau jadikan referensi Winning Hook.
            </p>
          </div>
          <span className="count-chip">{counts.due} jatuh tempo · {counts.inWindow} masuk jadwal</span>
        </div>

        <div className="chip-row filter-row">
          {filterChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className={`filter-chip ${filter === chip.id ? 'active' : ''}`}
              onClick={() => setFilter(chip.id)}
            >
              {chip.label} <span>{chip.count}</span>
            </button>
          ))}
        </div>

        {loading && !data ? (
          <div className="empty-state compact">
            <Icon name="loader" size={22} className="spin" />
            <h4>Memuat review loop...</h4>
          </div>
        ) : filtered.length === 0 ? (
          <div className="empty-state">
            <span className="empty-icon"><Icon name="activity" size={24} /></span>
            {counts.posted === 0 ? (
              <>
                <h4>Belum ada video berstatus POSTED.</h4>
                <p>Tandai video selesai diunggah di tab Publish &amp; Scheduler, lalu review H+1/H+3/H+7 akan muncul otomatis di sini.</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate?.('publish')}>
                  Ke Publish &amp; Scheduler <Icon name="arrowRight" size={15} />
                </button>
              </>
            ) : filter === 'in-window' ? (
              <>
                <h4>Belum ada video yang masuk jadwal cek H+1.</h4>
                <p>Video POSTED akan muncul di sini 1 hari setelah tayang. Anda tetap bisa melihat seluruh video POSTED atau mengisi evaluasi lebih awal.</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setFilter('all')}>
                  Lihat semua POSTED <Icon name="arrowRight" size={15} />
                </button>
              </>
            ) : filter === 'due' ? (
              <>
                <h4>Tidak ada review yang jatuh tempo.</h4>
                <p>Semua milestone yang sudah waktunya sudah dievaluasi. Lihat daftar lain untuk mengisi atau memperbarui data.</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setFilter('in-window')}>
                  Lihat yang masuk jadwal <Icon name="arrowRight" size={15} />
                </button>
              </>
            ) : (
              <>
                <h4>Belum ada video pada filter ini.</h4>
                <p>Ganti filter untuk melihat video POSTED lainnya.</p>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setFilter('all')}>
                  Semua POSTED <Icon name="arrowRight" size={15} />
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="review-grid">
            {filtered.map((job) => (
              <ReviewCard
                key={job.id}
                job={job}
                thresholds={thresholds}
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
            <p className="eyebrow">Koleksi Referensi · data/state/winning_hooks.json</p>
            <h2>Winning Hooks aktif dipelajari Gemini AI</h2>
            <p className="muted small">
              Pola hook &amp; struktur naskah dari video pemenang di bawah ini otomatis disuntikkan ke prompt Gemini
              (maks {data?.config?.maxWinningHooksInPrompt ?? 5} referensi terbaru) setiap kali Anda menekan Generate Naskah AI di Production Studio.
            </p>
          </div>
          <span className="count-chip">{winningHooks.length} referensi aktif</span>
        </div>

        {winningHooks.length === 0 ? (
          <div className="empty-state compact">
            <span className="empty-icon"><Icon name="trophy" size={22} /></span>
            <h4>Belum ada Winning Hook tersimpan.</h4>
            <p>Isi evaluasi pada video berperforma tinggi di atas, lalu klik <strong>Jadikan Referensi Winning Hook</strong>.</p>
          </div>
        ) : (
          <div className="hook-grid">
            {winningHooks.map((hook) => (
              <WinningHookCard
                key={hook.id}
                hook={hook}
                removing={removingId === hook.id}
                onRemove={handleRemoveHook}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
