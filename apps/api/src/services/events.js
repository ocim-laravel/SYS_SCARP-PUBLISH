import { EventEmitter } from 'node:events';

class SuiteEvents extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(100);
    this.recent = [];
  }

  publish(type, payload = {}) {
    const event = {
      type,
      at: new Date().toISOString(),
      ...payload
    };
    this.recent.push(event);
    if (this.recent.length > 200) {
      this.recent.splice(0, this.recent.length - 200);
    }
    this.emit('event', event);
    return event;
  }

  getRecent(limit = 50) {
    return this.recent.slice(-Math.max(1, limit));
  }
}

export const events = new SuiteEvents();
