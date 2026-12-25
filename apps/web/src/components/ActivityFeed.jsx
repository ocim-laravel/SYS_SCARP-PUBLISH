import { describeEvent, formatTime } from '../lib/format.js';

export function ActivityFeed({ events, limit = 9, title = 'Aktivitas real-time' }) {
  const rows = (events || [])
    .map((event) => ({ event, info: describeEvent(event) }))
    .filter((row) => row.info)
    .slice(0, limit);

  return (
    <section className="panel activity-panel">
      <div className="panel-head">
        <div>
          <p className="eyebrow">Log SSE</p>
          <h3>{title}</h3>
        </div>
        <span className="live-badge"><span className="live-dot" />live</span>
      </div>

      {rows.length === 0 ? (
        <p className="muted small activity-empty">Belum ada aktivitas. Jalankan scrape atau produksi untuk melihat event di sini.</p>
      ) : (
        <ul className="activity-list">
          {rows.map(({ event, info }, index) => (
            <li key={`${event.at}-${event.type}-${index}`} className="activity-item">
              <span className={`activity-mark tone-${info.tone}`} />
              <div className="activity-body">
                <p>{info.text}</p>
                <span className="activity-time">{formatTime(event.at)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
