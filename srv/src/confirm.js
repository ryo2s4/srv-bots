'use strict';

const crypto = require('node:crypto');

// Short-lived, one-time, actor-bound confirmations for destructive actions.
class ConfirmStore {
  constructor({ ttlMs = 120000, now = () => Date.now(), randomBytes = crypto.randomBytes, cleanupMs = 30000 } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.randomBytes = randomBytes;
    this.pending = new Map();
    this.timer = setInterval(() => this.cleanup(), cleanupMs);
    this.timer.unref?.();
  }

  create({ kind, payload, userId, guildId, ttlMs = this.ttlMs }) {
    const id = this.randomBytes(8).toString('hex');
    this.pending.set(id, {
      kind,
      payload,
      userId,
      guildId,
      expiresAt: this.now() + ttlMs,
    });
    return id;
  }

  get(id, { userId, guildId } = {}) {
    const entry = this.pending.get(id);
    if (!entry) return { ok: false, reason: 'missing' };
    if (this.now() > entry.expiresAt) {
      this.pending.delete(id);
      return { ok: false, reason: 'expired' };
    }
    if (entry.userId !== userId || entry.guildId !== guildId) {
      return { ok: false, reason: 'forbidden' };
    }
    return { ok: true, entry };
  }

  take(id, actor) {
    const result = this.get(id, actor);
    if (result.ok) this.pending.delete(id);
    return result;
  }

  cleanup() {
    const now = this.now();
    for (const [id, entry] of this.pending) {
      if (now > entry.expiresAt) this.pending.delete(id);
    }
  }

  stop() {
    clearInterval(this.timer);
    this.pending.clear();
  }
}

module.exports = { ConfirmStore };
