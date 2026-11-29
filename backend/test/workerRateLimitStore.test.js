const test = require('node:test');
const assert = require('node:assert/strict');
const WorkerRateLimitStore = require('../utils/workerRateLimitStore');

test('Worker rate-limit store avoids global timers and expires active keys on access', async () => {
  const store = new WorkerRateLimitStore();
  const originalNow = Date.now;
  let now = 1000;
  Date.now = () => now;

  try {
    store.init({ windowMs: 100 });
    assert.equal(store.interval, undefined);
    assert.equal((await store.increment('client-a')).totalHits, 1);
    assert.equal((await store.increment('client-a')).totalHits, 2);

    now = 1101;
    assert.equal((await store.increment('client-b')).totalHits, 1);
    assert.equal((await store.increment('client-a')).totalHits, 1);
  } finally {
    Date.now = originalNow;
  }
});
