const expressRateLimit = require('express-rate-limit');
const WorkerRateLimitStore = require('./workerRateLimitStore');

const rateLimit = (options) => expressRateLimit({
  ...options,
  ...(process.env.CLOUDFLARE_WORKER === 'true'
    ? { store: new WorkerRateLimitStore() }
    : {}),
});

module.exports = rateLimit;
