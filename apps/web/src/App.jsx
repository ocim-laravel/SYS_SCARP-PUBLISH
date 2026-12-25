import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './lib/api.js';
import { Icon } from './components/Icons.jsx';
import { ToastStack } from './components/ToastStack.jsx';
import { TerminalLog } from './components/TerminalLog.jsx';
import { GlobalProgressPanel } from './components/TaskProgress.jsx';
import { ScrapeStudio } from './pages/ScrapeStudio.jsx';
import { ProductionStudio } from './pages/ProductionStudio.jsx';
import { PublishStudio } from './pages/PublishStudio.jsx';
import { SettingsStudio } from './pages/SettingsStudio.jsx';
import { AnalyticsStudio } from './pages/AnalyticsStudio.jsx';

const TABS = [
  {
    id: 'scrape',
    step: '01',
    short: 'Scrape Studio',
    subtitle: 'Unduh & dokumentasi',
    kicker: 'Modul 1 · Scrape & Dokumentasi',
    icon: 'download',
    description: 'Tempel URL TikTok / IG Reels / YouTube Shorts (satuan atau massal), unduh via yt-dlp ke Drive D, putar preview video hasil unduhan, lalu lanjut ke Edit Video.'
  },
  {
    id: 'produce',
    step: '02',
    short: 'Edit Video Studio',
    subtitle: 'Edit video & metadata AI',
    kicker: 'Modul 2 · Edit Video & Metadata',
    icon: 'wand',
    description: 'Preview video sumber, atur trim/mute, lalu Gemini menulis judul, deskripsi, hashtag, keywords, dan meta untuk TikTok Affiliate, IG Reels, YouTube Shorts, dan FB Pro. FFmpeg NVENC merender video final tanpa voiceover.'
  },
  {
    id: 'publish',
    step: '03',
    short: 'Publish & Scheduler',
    subtitle: 'Antrean siap tayang',
    kicker: 'Modul 3 · Publish & Scheduler',
    icon: 'calendar',
    description: 'Salin paket metadata per platform & buka folder final, pilih platform target, jadwalkan dengan catch-up anti-spam, atau tandai Posted.'
  },
  {
    id: 'settings',
    step: '04',
    short: 'Settings & Status',
    subtitle: 'Sistem & preset',
    kicker: 'Sistem · Settings & Status',
    icon: 'settings',
    description: 'Indikator koneksi Gemini, ElevenLabs, Google Sheets, status encoder GPU, sisa ruang Drive C & D, dan editor preset suara.'
  },
  {
    id: 'analytics',
    step: '05',
    short: 'Analytics & Review Loop',
    subtitle: 'Evaluasi H+1 · H+3 · H+7',
    kicker: 'Bagian 5 · Guardrail Analytics & Review Loop',
    icon: 'activity',
    description: 'Pantau performa video POSTED di H+1, H+3, dan H+7, catat views/likes/comments/clicks, lalu jadikan video pemenang sebagai referensi Winning Hook yang dipelajari Gemini.'
  }
];

const REFRESH_EVENT_TYPES = new Set([
  'job.created',
  'job.updated',
  'scrape.completed',
  'scrape.failed',
  'produce.completed',
  'produce.failed',
  'produce.script.ready',
  'produce.metadata.ready',
  'produce.metadata.saved',
  'produce.voiceover.ready',
  'produce.render.ready',
  'publish.scheduled',
  'publish.posted',
  'publish.published',
  'settings.updated',
  'analytics.updated',
  'analytics.winning',
  'analytics.winning.removed'
]);

const MAX_EVENTS = 400;

export default function App() {
  const [tab, setTab] = useState('scrape');
  const [status, setStatus] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [events, setEvents] = useState([]);
  const [connection, setConnection] = useState('connecting');
  const [apiOnline, setApiOnline] = useState(true);
  const [bootError, setBootError] = useState('');
  const [toasts, setToasts] = useState([]);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [terminalOpen, setTerminalOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= 1024));

  const refreshTimer = useRef(null);
  const toastTimers = useRef(new Map());

  const notify = useCallback((message, tone = 'info') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setToasts((previous) => [...previous.slice(-3), { id, message, tone }]);
    const timer = setTimeout(() => {
      setToasts((previous) => previous.filter((toast) => toast.id !== id));
      toastTimers.current.delete(id);
    }, 5600);
    toastTimers.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id) => {
    const timer = toastTimers.current.get(id);
    if (timer) clearTimeout(timer);
    toastTimers.current.delete(id);
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);

  const refreshCore = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setRefreshing(true);
    try {
      const [nextStatus, nextJobs] = await Promise.all([api.get('/status'), api.get('/jobs')]);
      setStatus(nextStatus);
      setJobs(nextJobs.jobs || []);
      setApiOnline(true);
      setBootError('');
    } catch (error) {
      setApiOnline(false);
      setBootError(error.message);
      if (!silent) notify(error.message, 'error');
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, [notify]);

  const refreshAll = useCallback(async ({ silent = false } = {}) => {
    await refreshCore({ silent });
    setRefreshTick((value) => value + 1);
  }, [refreshCore]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      refreshCore({ silent: true }).finally(() => setRefreshTick((value) => value + 1));
    }, 380);
  }, [refreshCore]);

  useEffect(() => {
    refreshCore({ silent: true });
    return () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [refreshCore]);

  useEffect(() => {
    const timers = toastTimers.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, []);

  // Satu koneksi SSE untuk seluruh aplikasi: Terminal Log + pemicu refresh data.
  useEffect(() => {
    const source = new EventSource('/api/events');

    source.onopen = () => setConnection('online');
    source.onerror = () => setConnection('offline');

    const handleHello = (event) => {
      setConnection('online');
      try {
        const data = JSON.parse(event.data);
        const recent = Array.isArray(data.recent) ? data.recent.slice(-MAX_EVENTS) : [];
        setEvents(recent);
      } catch {
        // abaikan payload rusak
      }
      scheduleRefresh();
    };

    const handleSuite = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (!data?.type) return;
        setEvents((previous) => [...previous, data].slice(-MAX_EVENTS));
        if (REFRESH_EVENT_TYPES.has(data.type)) scheduleRefresh();
      } catch {
        // abaikan payload rusak
      }
    };

    source.addEventListener('hello', handleHello);
    source.addEventListener('suite', handleSuite);

    return () => {
      source.removeEventListener('hello', handleHello);
      source.removeEventListener('suite', handleSuite);
      source.close();
      setConnection('connecting');
    };
  }, [scheduleRefresh]);

  const activeTab = useMemo(() => TABS.find((item) => item.id === tab) || TABS[0], [tab]);

  const summary = useMemo(() => {
    const list = jobs || [];
    return {
      total: list.length,
      ready: list.filter((job) => job.status === 'EDITED').length,
      scheduled: list.filter((job) => job.status === 'SCHEDULED').length,
      posted: list.filter((job) => job.status === 'POSTED' || job.status === 'PUBLISHED').length
    };
  }, [jobs]);

  const caps = status?.capabilities;

  return (
    <div className={`app-shell ${terminalOpen ? 'terminal-open' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><Icon name="play" size={20} /></span>
          <div className="brand-copy">
            <strong>Affiliate Clipper</strong>
            <span>SUITE · DASHBOARD LOKAL</span>
          </div>
        </div>

        <nav className="nav" aria-label="Ruang kerja modular">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${tab === item.id ? 'active' : ''}`}
              onClick={() => setTab(item.id)}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              <span className="nav-num">{item.step}</span>
              <span className="nav-icon"><Icon name={item.icon} size={17} /></span>
              <span className="nav-text">
                <strong>{item.short}</strong>
                <small>{item.subtitle}</small>
              </span>
            </button>
          ))}
        </nav>

        <div className="sidebar-foot">
          <div className="foot-card">
            <p className="eyebrow">Ringkasan antrean</p>
            <div className="foot-row"><span>Total job</span><strong>{summary.total}</strong></div>
            <div className="foot-row"><span>Siap tayang</span><strong>{summary.ready}</strong></div>
            <div className="foot-row"><span>Terjadwal</span><strong>{summary.scheduled}</strong></div>
            <div className="foot-row"><span>Posted</span><strong>{summary.posted}</strong></div>
            <div className="foot-row"><span>Encoder</span><strong>{caps?.encoder || 'h264_nvenc'}</strong></div>
            <div className="foot-row"><span>Sheets</span><strong>{caps?.sheets?.configured ? 'aktif' : 'fallback lokal'}</strong></div>
          </div>
          <p className="foot-note">Drive D · API :4000 · Web :5173</p>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="page-heading">
            <p className="eyebrow">{activeTab.step} · {activeTab.kicker}</p>
            <h1>{activeTab.short}</h1>
            <p className="page-desc">{activeTab.description}</p>
          </div>
          <div className="topbar-actions">
            <span className={`connection conn-${connection}`} title="Koneksi Server-Sent Events /api/events">
              <span className="conn-dot" />
              {connection === 'online' ? 'SSE real-time aktif' : connection === 'connecting' ? 'Menghubungkan SSE...' : 'SSE menyambung ulang...'}
            </span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => refreshAll()} disabled={refreshing}>
              <Icon name="refresh" size={15} className={refreshing ? 'spin' : ''} /> Segarkan
            </button>
          </div>
        </header>

        {!apiOnline && (
          <div className="notice notice-danger boot-notice" role="alert">
            <Icon name="alert" size={18} />
            <div>
              <strong>Backend API belum tersambung di port 4000.</strong>
              <p>{bootError || 'Jalankan start-suite.bat di root proyek, atau npm run dev.'} Setelah API hidup, data akan termuat otomatis lewat SSE.</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => refreshAll()}>Coba lagi</button>
          </div>
        )}

        <GlobalProgressPanel events={events} />

        <div className="tab-content">
          {tab === 'scrape' && (
            <ScrapeStudio
              status={status}
              jobs={jobs}
              events={events}
              onRefresh={refreshAll}
              notify={notify}
              onNavigate={setTab}
            />
          )}
          {tab === 'produce' && (
            <ProductionStudio
              status={status}
              jobs={jobs}
              events={events}
              onRefresh={refreshAll}
              notify={notify}
              onNavigate={setTab}
            />
          )}
          {tab === 'publish' && (
            <PublishStudio
              refreshTick={refreshTick}
              events={events}
              onRefresh={refreshAll}
              notify={notify}
              onNavigate={setTab}
            />
          )}
          {tab === 'settings' && <SettingsStudio notify={notify} />}
          {tab === 'analytics' && (
            <AnalyticsStudio
              refreshTick={refreshTick}
              events={events}
              onRefresh={refreshAll}
              notify={notify}
              onNavigate={setTab}
            />
          )}
        </div>
      </main>

      <TerminalLog
        events={events}
        connection={connection}
        open={terminalOpen}
        onToggle={() => setTerminalOpen((value) => !value)}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
