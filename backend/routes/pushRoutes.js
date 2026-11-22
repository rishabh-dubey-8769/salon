const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  getPushConfig,
  getPushStatus,
  savePushSubscription,
  removePushSubscription,
} = require('../controllers/pushController');
const { protect } = require('../middleware/authMiddleware');

const router = express.Router();
const subscriptionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

router.get('/config', getPushConfig);
router.use(protect);
router.get('/status', getPushStatus);
router.post('/subscriptions', subscriptionLimiter, savePushSubscription);
router.delete('/subscriptions', subscriptionLimiter, removePushSubscription);

module.exports = router;
