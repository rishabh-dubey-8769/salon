const { MemoryStore } = require('express-rate-limit');

class WorkerRateLimitStore extends MemoryStore {
  init(options) {
    this.windowMs = options.windowMs;
    this.validations?.windowMs(this.windowMs);
    this.nextCleanupAt = Date.now() + this.windowMs;
  }

  async increment(key) {
    const now = Date.now();
    if (now >= this.nextCleanupAt) {
      this.clearExpired();
      this.nextCleanupAt = now + this.windowMs;
    }
    return super.increment(key);
  }
}

module.exports = WorkerRateLimitStore;
