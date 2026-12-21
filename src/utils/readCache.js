const DEFAULT_TTL_MS = 20000;

class ReadCache {
  constructor() {
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key, val, ttlMs = DEFAULT_TTL_MS) {
    const effectiveTtl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
    this.store.set(key, {
      value: val,
      expiresAt: Date.now() + effectiveTtl,
    });
    return val;
  }

  invalidate(key) {
    return this.store.delete(key);
  }

  invalidatePrefix(prefix) {
    let count = 0;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        count += 1;
      }
    }
    return count;
  }

  clear() {
    this.store.clear();
  }
}

module.exports = new ReadCache();
module.exports.ReadCache = ReadCache;
module.exports.DEFAULT_TTL_MS = DEFAULT_TTL_MS;
