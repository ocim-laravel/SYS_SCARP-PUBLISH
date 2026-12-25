import { statusMeta } from '../lib/format.js';

export function StatusPill({ status, label }) {
  const meta = statusMeta(status);
  return (
    <span className={`pill pill-${meta.tone}`}>
      <span className="pill-dot" />
      {label || meta.label}
    </span>
  );
}
