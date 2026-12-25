import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';
import { copyText } from '../lib/clipboard.js';
import { formatTime, terminalLineFromEvent, terminalSourceLabel } from '../lib/format.js';

/**
 * Panel Terminal Log Real-Time (bagian bawah layar).
 * Menampilkan event SSE dari GET /api/events: yt-dlp, Gemini, ElevenLabs,
 * FFmpeg NVENC, Google Sheets, publish, queue, dan settings.
 */
export function TerminalLog({ events, connection, open, onToggle }) {
  const [clearedCount, setClearedCount] = useState(0);
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef(null);
  const copyTimer = useRef(null);

  const lines = useMemo(() => {
    const source = Array.isArray(events) ? events : [];
    const mapped = [];
    for (let index = 0; index < source.length; index += 1) {
      const line = terminalLineFromEvent(source[index]);
      if (line) mapped.push({ ...line, key: `${line.at || 't'}-${line.type || 'e'}-${index}` });
    }
    return mapped;
  }, [events]);

  const hidden = Math.min(clearedCount, lines.length);
  const visible = useMemo(() => lines.slice(hidden), [lines, hidden]);
  const lastKey = visible.length ? visible[visible.length - 1].key : '';

  useEffect(() => {
    if (clearedCount > lines.length) setClearedCount(lines.length);
  }, [lines.length, clearedCount]);

  useEffect(() => {
    if (!open || !autoScroll) return;
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [open, autoScroll, lastKey, visible.length]);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  async function handleCopy() {
    if (!visible.length) return;
    const text = visible.map((line) => `[${formatTime(line.at)}] [${terminalSourceLabel(line.source)}] ${line.text}`).join('\n');
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1800);
  }

  const statusLabel = connection === 'online' ? 'SSE tersambung' : connection === 'connecting' ? 'menyambung...' : 'terputus — menyambung ulang';

  return (
    <section className={`terminal-dock ${open ? 'expanded' : ''}`} aria-label="Terminal log real-time">
      <header className="terminal-head">
        <button type="button" className="terminal-toggle" onClick={onToggle} aria-expanded={open}>
          <span className="terminal-icon"><Icon name="terminal" size={17} /></span>
          <strong>Terminal Log Real-Time</strong>
          <span className={`terminal-status conn-${connection}`}>
            <span className="terminal-dot" />
            {statusLabel}
          </span>
          <span className="terminal-count">{visible.length} baris</span>
          <span className="terminal-chevron"><Icon name={open ? 'chevronDown' : 'chevronUp'} size={16} /></span>
        </button>

        <div className="terminal-tools">
          <label className="terminal-auto" title="Selalu gulir ke log terbaru">
            <input type="checkbox" checked={autoScroll} onChange={(event) => setAutoScroll(event.target.checked)} />
            <span>Auto-scroll</span>
          </label>
          <button type="button" className="terminal-tool-btn" onClick={handleCopy} disabled={!visible.length} title="Salin semua baris log">
            <Icon name={copied ? 'check' : 'copy'} size={14} />
            <span>{copied ? 'Tersalin' : 'Salin'}</span>
          </button>
          <button type="button" className="terminal-tool-btn" onClick={() => setClearedCount(lines.length)} disabled={!visible.length} title="Bersihkan tampilan log">
            <Icon name="trash" size={14} />
            <span>Bersihkan</span>
          </button>
        </div>
      </header>

      {open && (
        <div className="terminal-body" ref={bodyRef} role="log" aria-live="polite">
          {visible.length === 0 ? (
            <div className="terminal-empty">
              <Icon name="terminal" size={18} />
              <p>Belum ada log. Jalankan scrape atau produksi untuk melihat progres yt-dlp, Gemini, ElevenLabs, dan FFmpeg NVENC secara langsung.</p>
            </div>
          ) : (
            visible.map((line) => (
              <div key={line.key} className={`terminal-line level-${line.level || 'info'}`}>
                <span className="terminal-time">{formatTime(line.at)}</span>
                <span className={`terminal-source src-${line.source}`}>{terminalSourceLabel(line.source)}</span>
                <span className="terminal-text">{line.text}</span>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}
