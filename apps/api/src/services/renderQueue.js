import { env } from '../config/env.js';
import { events } from './events.js';

/**
 * Antrean serial: maksimal 1 job render aktif pada satu waktu (guardrail GTX 1650).
 */
class RenderQueue {
  constructor() {
    this._chain = Promise.resolve();
    this._active = 0;
    this._pending = 0;
    this._activeJobId = null;
  }

  getStatus() {
    return {
      active: this._active,
      pending: this._pending,
      maxConcurrent: env.maxConcurrentRenders,
      activeJobId: this._activeJobId
    };
  }

  enqueue(jobId, task) {
    this._pending += 1;
    events.publish('render.queued', { jobId, queue: this.getStatus() });

    const run = async () => {
      this._pending = Math.max(0, this._pending - 1);
      this._active = 1;
      this._activeJobId = jobId;
      events.publish('render.started', { jobId, queue: this.getStatus() });
      try {
        return await task();
      } finally {
        this._active = 0;
        this._activeJobId = null;
        events.publish('render.finished', { jobId, queue: this.getStatus() });
      }
    };

    const result = this._chain.then(run, run);
    this._chain = result.then(() => undefined, () => undefined);
    return result;
  }
}

export const renderQueue = new RenderQueue();
