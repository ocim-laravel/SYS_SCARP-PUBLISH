import { Icon } from './Icons.jsx';

const TONE_ICON = { success: 'check', error: 'alert', info: 'info' };

export function ToastStack({ toasts, onDismiss }) {
  if (!toasts.length) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.tone || 'info'}`}>
          <Icon name={TONE_ICON[toast.tone] || 'info'} size={17} />
          <span>{toast.message}</span>
          <button type="button" className="toast-close" onClick={() => onDismiss(toast.id)} aria-label="Tutup notifikasi">
            <Icon name="x" size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
