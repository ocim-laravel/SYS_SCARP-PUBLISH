import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { formatBytes, formatTime, platformLabel, platformsLabel } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';

function formFromElevenLabs(el = {}) {
  return {
    voiceId: el.voiceId || '',
    modelId: el.modelId || 'eleven_multilingual_v2',
    stability: Number.isFinite(Number(el.stability)) ? Number(el.stability) : 0.5,
    similarityBoost: Number.isFinite(Number(el.similarityBoost)) ? Number(el.similarityBoost) : 0.75,
    style: Number.isFinite(Number(el.style)) ? Number(el.style) : 0.2,
    useSpeakerBoost: el.useSpeakerBoost !== false
  };
}

function SliderField({ label, hint, value, onChange, disabled, min = 0, max = 1, step = 0.01 }) {
  return (
    <label className="slider-field">
      <span className="slider-head">
        <span className="field-label">{label}</span>
        <output className="slider-value">{Number(value).toFixed(2)}</output>
      </span>
      <input
        className="range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        disabled={disabled}
      />
      {hint && <span className="slider-hint">{hint}</span>}
    </label>
  );
}

function StatusCard({ icon, title, tone, badge, detail }) {
  return (
    <div className={`status-card tone-${tone}`}>
      <span className="status-card-icon"><Icon name={icon} size={18} /></span>
      <div className="status-card-body">
        <div className="status-card-top">
          <strong>{title}</strong>
          <span className={`state-badge tone-${tone}`}>{badge}</span>
        </div>
        <p>{detail}</p>
      </div>
    </div>
  );
}

export function SettingsStudio({ notify }) {
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState(null);
  const [baseline, setBaseline] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(async () => {
    try {
      const snapshot = await api.get('/settings');
      setSettings(snapshot);
      const nextForm = formFromElevenLabs(snapshot.elevenlabs);
      setForm(nextForm);
      setBaseline(nextForm);
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const isDirty = useMemo(() => {
    if (!form || !baseline) return false;
    return form.voiceId.trim() !== baseline.voiceId.trim()
      || form.modelId.trim() !== baseline.modelId.trim()
      || Number(form.stability) !== Number(baseline.stability)
      || Number(form.similarityBoost) !== Number(baseline.similarityBoost)
      || Number(form.style) !== Number(baseline.style)
      || Boolean(form.useSpeakerBoost) !== Boolean(baseline.useSpeakerBoost);
  }, [form, baseline]);

  async function handleProbe() {
    if (probing) return;
    setProbing(true);
    try {
      const response = await api.post('/settings/probe-encoder', {});
      setSettings((previous) => (previous ? { ...previous, encoder: response.encoder } : previous));
      const nvenc = response.encoder?.probes?.find((probe) => probe.encoder === 'h264_nvenc');
      if (response.encoder?.nvencAvailable) {
        notify(`Encoder h264_nvenc tersedia (${nvenc?.durationMs ?? '?'} ms). Render GPU siap dipakai.`, 'success');
      } else {
        notify(`h264_nvenc tidak tersedia${nvenc?.error ? ` (${nvenc.error})` : ''}. Render akan memakai fallback libx264.`, 'info');
      }
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setProbing(false);
    }
  }

  async function handleSave(event) {
    event.preventDefault();
    if (!form || saving || !isDirty) return;

    const payload = {
      voiceId: form.voiceId.trim(),
      modelId: form.modelId.trim(),
      stability: Number(form.stability),
      similarityBoost: Number(form.similarityBoost),
      style: Number(form.style),
      useSpeakerBoost: Boolean(form.useSpeakerBoost)
    };
    if (!/^[A-Za-z0-9_-]{0,64}$/.test(payload.voiceId)) {
      notify('Voice ID hanya boleh berisi huruf, angka, garis bawah, atau tanda hubung (maks 64 karakter).', 'error');
      return;
    }
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(payload.modelId)) {
      notify('Model ID ElevenLabs tidak valid (contoh: eleven_multilingual_v2).', 'error');
      return;
    }

    setSaving(true);
    try {
      const response = await api.put('/settings/elevenlabs', payload);
      setSettings((previous) => {
        if (!previous) return previous;
        return {
          ...previous,
          elevenlabs: { ...previous.elevenlabs, ...response.elevenlabs },
          integrations: {
            ...previous.integrations,
            elevenlabs: { ...previous.integrations.elevenlabs, modelId: response.elevenlabs.modelId }
          }
        };
      });
      const nextForm = formFromElevenLabs(response.elevenlabs);
      setForm(nextForm);
      setBaseline(nextForm);
      notify(`Preset ElevenLabs disimpan (${response.changed.join(', ')}). Langsung berlaku untuk voiceover berikutnya.`, 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setSaving(false);
    }
  }

  function handleReset() {
    if (baseline) setForm({ ...baseline });
  }

  if (loading && !settings) {
    return (
      <section className="panel">
        <div className="empty-state compact">
          <Icon name="loader" size={22} className="spin" />
          <h4>Memuat status sistem &amp; pengaturan...</h4>
          <p>Menguji encoder GPU dan membaca ruang Drive C/D.</p>
        </div>
      </section>
    );
  }

  if (!settings) {
    return (
      <section className="panel">
        <div className="inline-error" role="alert">
          <Icon name="alert" size={17} />
          <span>{error || 'Gagal memuat pengaturan.'}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={loadSettings}>Coba lagi</button>
        </div>
      </section>
    );
  }

  const { integrations, encoder, disks, elevenlabs, schedule, paths, warnings } = settings;
  const nvenc = encoder?.probes?.find((probe) => probe.encoder === 'h264_nvenc') || null;
  const nvencOk = Boolean(nvenc?.available);

  const integrationCards = [
    {
      icon: 'sparkles',
      title: 'Gemini API',
      tone: integrations.gemini.configured ? 'ok' : 'off',
      badge: integrations.gemini.configured ? 'Terkonfigurasi' : 'Belum diisi',
      detail: integrations.gemini.configured
        ? `Model ${integrations.gemini.model} siap menulis naskah + subtitle.`
        : 'GEMINI_API_KEY belum diisi di .env. Generate Naskah AI nonaktif sampai API di-restart dengan kunci.'
    },
    {
      icon: 'mic',
      title: 'ElevenLabs API',
      tone: integrations.elevenlabs.configured ? 'ok' : 'off',
      badge: integrations.elevenlabs.configured ? 'Terkonfigurasi' : 'Belum diisi',
      detail: `${integrations.elevenlabs.configured ? 'API key aktif' : 'ELEVENLABS_API_KEY belum diisi'} · model ${elevenlabs.modelId} · voice ${elevenlabs.effectiveVoiceId || 'otomatis (premade)'}.`
    },
    {
      icon: 'database',
      title: 'Google Sheets',
      tone: integrations.sheets.configured ? 'ok' : 'warn',
      badge: integrations.sheets.configured ? 'Terkonfigurasi' : 'Fallback lokal',
      detail: integrations.sheets.configured
        ? 'Tab ContentQueue & ScrapeDocumentation aktif untuk dokumentasi dan antrean.'
        : (integrations.sheets.reason || 'GOOGLE_SHEETS_ID belum diisi — data dicatat ke data/state/sheets_fallback.json.')
    },
    {
      icon: 'download',
      title: 'yt-dlp',
      tone: integrations.ytdlp.available ? 'ok' : 'off',
      badge: integrations.ytdlp.available ? 'Tersedia' : 'Tidak ditemukan',
      detail: integrations.ytdlp.available ? integrations.ytdlp.path : 'Letakkan binary portable di bin/yt-dlp.exe.'
    },
    {
      icon: 'film',
      title: 'FFmpeg',
      tone: integrations.ffmpeg.available ? 'ok' : 'off',
      badge: integrations.ffmpeg.available ? 'Tersedia' : 'Tidak ditemukan',
      detail: integrations.ffmpeg.available ? integrations.ffmpeg.path : 'Pasang FFmpeg di PATH atau bin/ffmpeg.exe.'
    },
    {
      icon: 'activity',
      title: 'FFprobe',
      tone: integrations.ffprobe.available ? 'ok' : 'off',
      badge: integrations.ffprobe.available ? 'Tersedia' : 'Tidak ditemukan',
      detail: integrations.ffprobe.available ? integrations.ffprobe.path : 'Pasang FFprobe di PATH atau bin/ffprobe.exe.'
    }
  ];

  const effectiveVoiceLabel = elevenlabs.effectiveVoiceId || 'otomatis (voice premade pertama)';
  const effectiveSourceLabel = elevenlabs.effectiveVoiceSource === 'presets.json'
    ? 'config/presets.json'
    : elevenlabs.effectiveVoiceSource === '.env'
      ? 'ELEVENLABS_VOICE_ID di .env'
      : 'otomatis — voice premade pertama dari akun ElevenLabs';

  return (
    <div className="stack">
      {error && (
        <div className="inline-error" role="alert">
          <Icon name="alert" size={17} />
          <span>{error}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={loadSettings}>Coba lagi</button>
        </div>
      )}

      {warnings?.length > 0 && (
        <div className="notice notice-warn">
          <Icon name="alert" size={17} />
          <div>
            <strong>Catatan sistem:</strong>
            {warnings.map((warning) => <p key={warning}>{warning}</p>)}
          </div>
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Settings &amp; System Status</p>
            <h2>Status koneksi layanan</h2>
            <p className="muted small">Indikator konfigurasi API, Google Sheets, dan binary lokal. Kunci API tidak pernah dikirim ke browser.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadSettings} disabled={saving || probing}>
            <Icon name="refresh" size={15} /> Segarkan
          </button>
        </div>
        <div className="status-grid">
          {integrationCards.map((card) => <StatusCard key={card.title} {...card} />)}
        </div>
      </section>

      <div className="two-col">
        <section className="panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">GPU Encoder</p>
              <h3>Encoder video (h264_nvenc)</h3>
              <p className="muted small">Probe runtime sebelum render; AV1 ditolak keras.</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={handleProbe} disabled={probing}>
              {probing ? <Icon name="loader" size={15} className="spin" /> : <Icon name="refresh" size={15} />}
              {probing ? 'Menguji...' : 'Uji Ulang Encoder'}
            </button>
          </div>

          <div className={`encoder-hero ${nvencOk ? 'ok' : 'bad'}`}>
            <span className="encoder-hero-icon"><Icon name="cpu" size={24} /></span>
            <div>
              <span>h264_nvenc (GPU NVIDIA)</span>
              <strong>{nvenc ? (nvencOk ? 'Tersedia & siap dipakai' : 'Tidak tersedia') : 'Belum diuji'}</strong>
              <p>
                {nvenc
                  ? (nvencOk
                    ? `Probe berhasil dalam ${nvenc.durationMs} ms. Encoder aktif: ${encoder.activeEncoder || 'h264_nvenc'}.`
                    : `${nvenc.error || 'Probe gagal'} — render otomatis memakai fallback ${encoder.fallback}.`)
                  : 'Klik "Uji Ulang Encoder" untuk menjalankan probe.'}
              </p>
            </div>
          </div>

          <ul className="probe-list">
            {(encoder?.probes || []).map((probe) => (
              <li key={probe.encoder} className={probe.available ? 'ok' : 'bad'}>
                <span className="probe-dot" />
                <strong>{probe.encoder}</strong>
                <span className="probe-status">{probe.available ? 'tersedia' : 'gagal'}</span>
                <span className="probe-ms">{Number(probe.durationMs || 0)} ms</span>
                {probe.error && <span className="probe-error" title={probe.error}>{probe.error}</span>}
              </li>
            ))}
          </ul>

          <dl className="kv-list">
            <div><dt>Encoder pilihan (.env)</dt><dd>{encoder?.preferred || '—'}</dd></div>
            <div><dt>Encoder aktif saat ini</dt><dd>{encoder?.activeEncoder || '— (tidak ada encoder tersedia)'}</dd></div>
            <div><dt>Fallback otomatis</dt><dd>{encoder?.fallback || 'libx264'}</dd></div>
            <div><dt>Terakhir diuji</dt><dd>{formatTime(encoder?.checkedAt)}</dd></div>
          </dl>
          <p className="hint">Hasil probe di-cache per proses API. Render berjalan serial (maks 1 job) dan otomatis mengulang dengan libx264 bila NVENC gagal saat encode.</p>
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">Storage</p>
              <h3>Sisa ruang Drive C &amp; D</h3>
              <p className="muted small">Cache npm, media, temp, dan state proyek berada di Drive D sesuai <code>.npmrc</code> root.</p>
            </div>
            <span className="count-chip">Drive D utama</span>
          </div>

          <div className="disk-list">
            {(disks || []).map((disk) => {
              const isLow = disk.ok && ((disk.drive === 'C:' && disk.freeBytes < 5 * 1024 ** 3) || disk.usedPercent >= 88);
              return (
                <div key={disk.drive} className={`disk-card ${isLow ? 'low' : ''}`}>
                  <div className="disk-head">
                    <span className="disk-drive"><Icon name="hardDrive" size={17} /> Drive {disk.drive}</span>
                    {disk.ok ? (
                      <strong>{formatBytes(disk.freeBytes)} <small>sisa</small></strong>
                    ) : (
                      <span className="error-text">gagal dibaca</span>
                    )}
                  </div>
                  {disk.ok ? (
                    <>
                      <div className="meter" role="progressbar" aria-valuenow={disk.usedPercent} aria-valuemin={0} aria-valuemax={100} aria-label={`Pemakaian Drive ${disk.drive}`}>
                        <span style={{ width: `${Math.min(100, Math.max(0, disk.usedPercent))}%` }} />
                      </div>
                      <p className="disk-meta">
                        Terpakai {disk.usedPercent}% dari {formatBytes(disk.totalBytes)} · sisa {disk.freePercent}% ({formatBytes(disk.freeBytes)})
                      </p>
                      {isLow && <p className="disk-warning"><Icon name="alert" size={13} /> Ruang drive menipis — pindahkan/bersihkan file lama.</p>}
                    </>
                  ) : (
                    <p className="disk-meta">{disk.error}</p>
                  )}
                </div>
              );
            })}
          </div>
          <p className="hint">Semua media hasil scrape/render tersimpan di Drive D (<code>{paths?.mediaBaseDir}</code>). Drive C tidak dipakai untuk cache npm maupun file proyek.</p>
        </section>
      </div>

      <div className="two-col">
        <section className="panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">Preset Suara · config/presets.json</p>
              <h3>Editor ElevenLabs</h3>
              <p className="muted small">Ubah voice_id, stability, similarity_boost, dan parameter lain untuk voiceover berikutnya.</p>
            </div>
            {isDirty && <span className="dirty-tag">Belum disimpan</span>}
          </div>

          {form && (
            <form className="preset-form" onSubmit={handleSave}>
              <label className="field">
                <span className="field-label">Voice ID <span className="optional">kosongkan = otomatis</span></span>
                <div className="input-shell">
                  <Icon name="mic" size={16} />
                  <input
                    type="text"
                    value={form.voiceId}
                    onChange={(event) => setForm((previous) => ({ ...previous, voiceId: event.target.value }))}
                    placeholder="mis. 21m00Tcm4TlvDq8ikWAM"
                    maxLength={64}
                    disabled={saving}
                    spellCheck="false"
                    autoComplete="off"
                  />
                </div>
              </label>
              <p className="hint voice-effective">
                Voice efektif: <code>{effectiveVoiceLabel}</code> · sumber: <strong>{effectiveSourceLabel}</strong>
              </p>

              <label className="field">
                <span className="field-label">Model ElevenLabs</span>
                <div className="input-shell">
                  <Icon name="cpu" size={16} />
                  <input
                    type="text"
                    value={form.modelId}
                    onChange={(event) => setForm((previous) => ({ ...previous, modelId: event.target.value }))}
                    placeholder="eleven_multilingual_v2"
                    maxLength={64}
                    disabled={saving}
                    spellCheck="false"
                    autoComplete="off"
                  />
                </div>
              </label>

              <SliderField
                label="Stability"
                hint="Nilai rendah lebih ekspresif, tinggi lebih stabil/konsisten."
                value={form.stability}
                onChange={(value) => setForm((previous) => ({ ...previous, stability: value }))}
                disabled={saving}
              />
              <SliderField
                label="Similarity Boost"
                hint="Kemiripan dengan karakter suara asli (0–1)."
                value={form.similarityBoost}
                onChange={(value) => setForm((previous) => ({ ...previous, similarityBoost: value }))}
                disabled={saving}
              />
              <SliderField
                label="Style"
                hint="Gaya ekspresif tambahan (0 = paling netral)."
                value={form.style}
                onChange={(value) => setForm((previous) => ({ ...previous, style: value }))}
                disabled={saving}
              />

              <label className="toggle-row">
                <input
                  type="checkbox"
                  checked={form.useSpeakerBoost}
                  onChange={(event) => setForm((previous) => ({ ...previous, useSpeakerBoost: event.target.checked }))}
                  disabled={saving}
                />
                <span>
                  <strong>Use Speaker Boost</strong>
                  <small>Memperkuat karakter suara pembicara.</small>
                </span>
              </label>

              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={!isDirty || saving}>
                  {saving ? <Icon name="loader" size={16} className="spin" /> : <Icon name="save" size={16} />}
                  {saving ? 'Menyimpan...' : 'Simpan Preset'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleReset} disabled={!isDirty || saving}>
                  Reset
                </button>
              </div>

              <p className="hint">
                Tersimpan ke <code>config/presets.json</code> → section <code>elevenlabs</code>. <code>loadPreset()</code> membaca ulang file di setiap voiceover,
                jadi perubahan langsung berlaku tanpa restart API. Output <code>{elevenlabs.outputFormat}</code> · retry maks {elevenlabs.maxRetries}x · timeout {Math.round((elevenlabs.timeoutMs || 0) / 1000)} dtk.
              </p>
            </form>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">Scheduler &amp; Akun</p>
              <h3>Konfigurasi Modul 3</h3>
              <p className="muted small">Ringkasan <code>config/schedule.json</code> dan template akun.</p>
            </div>
            <span className={`status-tag ${schedule?.enabled ? 'ok' : 'bad'}`}>{schedule?.enabled ? 'scheduler aktif' : 'scheduler nonaktif'}</span>
          </div>

          <dl className="kv-list schedule-kv">
            <div><dt>Zona waktu</dt><dd>{schedule?.timezone || '—'}</dd></div>
            <div><dt>Jam tayang pilihan</dt><dd>{schedule?.timeSlots?.join(' · ') || '—'}</dd></div>
            <div><dt>Hari aktif</dt><dd>{schedule?.activeDays?.join(', ') || '—'}</dd></div>
            <div><dt>Catch-up anti-spam</dt><dd>{schedule?.catchUp?.enabled ? `jeda ${schedule.catchUp.minGapMinutes}–${schedule.catchUp.maxGapMinutes} mnt · maks ${schedule.catchUp.maxItemsPerWindow} item` : 'nonaktif'}</dd></div>
            <div><dt>Mulai catch-up</dt><dd>+{schedule?.catchUp?.startDelayMinutes ?? 5} menit · aktif bila slot &gt; {schedule?.catchUp?.triggerIfNextSlotFartherThanMinutes ?? 60} menit</dd></div>
            <div><dt>Platform default</dt><dd>{platformsLabel(schedule?.defaultPlatforms, schedule?.platforms) || '—'}</dd></div>
            <div><dt>Platform tersedia</dt><dd>{(schedule?.platforms || []).map((item) => platformLabel(item.id, schedule.platforms)).join(' · ') || '—'}</dd></div>
            <div><dt>File jadwal</dt><dd className="mono-sm">{paths?.scheduleConfigPath}</dd></div>
            <div><dt>Template akun</dt><dd className="mono-sm">{paths?.accountsExamplePath} {paths?.accountsExampleExists ? '(ada)' : '(tidak ditemukan)'}</dd></div>
          </dl>

          <p className="hint">
            Edit <code>config/schedule.json</code> untuk mengubah jam tayang atau jeda catch-up; salin <code>config/accounts.example.json</code> menjadi
            <code> config/accounts.json</code> untuk memetakan akun &amp; niche Anda. Upload ke platform tetap manual (keranjang kuning / upload langsung) dari Tab Publish &amp; Scheduler.
          </p>

          <dl className="kv-list paths-kv">
            <div><dt>Project root</dt><dd className="mono-sm">{paths?.projectRoot}</dd></div>
            <div><dt>Media base</dt><dd className="mono-sm">{paths?.mediaBaseDir}</dd></div>
            <div><dt>Preset</dt><dd className="mono-sm">{paths?.presetPath}</dd></div>
            <div><dt>State</dt><dd className="mono-sm">{paths?.stateDir}</dd></div>
            <div><dt>Total job</dt><dd>{settings.jobs?.total ?? 0} job</dd></div>
          </dl>
        </section>
      </div>
    </div>
  );
}
