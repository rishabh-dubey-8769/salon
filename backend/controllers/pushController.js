const PushSubscription = require('../models/pushSubscription');
const { getPublicKey, isConfigured } = require('../utils/webPush');

const isAllowedPushEndpoint = (value) => {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase();
    return host === 'fcm.googleapis.com' ||
      host === 'web.push.apple.com' ||
      host.endsWith('.push.apple.com') ||
      host === 'push.services.mozilla.com' ||
      host.endsWith('.push.services.mozilla.com');
  } catch {
    return false;
  }
};

const getPushConfig = (_req, res) => {
  const publicKey = getPublicKey();
  return res.json({
    success: true,
    enabled: Boolean(publicKey),
    publicKey: publicKey || null,
  });
};

const getPushStatus = async (req, res, next) => {
  try {
    const endpoint = typeof req.query.endpoint === 'string' ? req.query.endpoint : '';
    const subscribed = endpoint && isAllowedPushEndpoint(endpoint)
      ? Boolean(await PushSubscription.exists({ userId: req.user._id, endpoint }))
      : false;
    return res.json({ success: true, configured: isConfigured(), subscribed });
  } catch (error) {
    return next(error);
  }
};

const savePushSubscription = async (req, res, next) => {
  try {
    const { endpoint, keys, expirationTime = null } = req.body || {};
    if (!isConfigured()) {
      return res.status(503).json({ success: false, message: 'Device notifications are not configured on the server yet.' });
    }
    if (
      !isAllowedPushEndpoint(endpoint) ||
      !keys ||
      typeof keys.p256dh !== 'string' ||
      keys.p256dh.length > 200 ||
      !/^[A-Za-z0-9_-]+$/.test(keys.p256dh) ||
      typeof keys.auth !== 'string' ||
      keys.auth.length > 100 ||
      !/^[A-Za-z0-9_-]+$/.test(keys.auth) ||
      (expirationTime !== null && !Number.isFinite(expirationTime))
    ) {
      return res.status(400).json({ success: false, message: 'The browser sent an invalid push subscription.' });
    }
    await PushSubscription.updateOne(
      { endpoint },
      {
        $set: {
          userId: req.user._id,
          endpoint,
          keys: { p256dh: keys.p256dh, auth: keys.auth },
          expirationTime,
        },
      },
      { upsert: true, runValidators: true }
    );
    return res.json({ success: true, message: 'Device notifications are enabled on this device.' });
  } catch (error) {
    return next(error);
  }
};

const removePushSubscription = async (req, res, next) => {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (!isAllowedPushEndpoint(endpoint)) {
      return res.status(400).json({ success: false, message: 'The browser sent an invalid push subscription.' });
    }
    await PushSubscription.deleteOne({ userId: req.user._id, endpoint });
    return res.json({ success: true, message: 'Device notifications are disabled on this device.' });
  } catch (error) {
    return next(error);
  }
};

module.exports = { getPushConfig, getPushStatus, savePushSubscription, removePushSubscription };
