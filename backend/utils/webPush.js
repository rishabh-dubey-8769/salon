const webpush = require('web-push');
const PushSubscription = require('../models/pushSubscription');

let configuredKeys = '';

const getVapidConfig = () => ({
  publicKey: process.env.PUSH_VAPID_PUBLIC_KEY || '',
  privateKey: process.env.PUSH_VAPID_PRIVATE_KEY || '',
  subject: process.env.PUSH_VAPID_SUBJECT || '',
});

const getPublicKey = () => {
  const { publicKey, privateKey, subject } = getVapidConfig();
  if (!publicKey || !privateKey || !subject) return null;
  const signature = `${publicKey}:${privateKey}:${subject}`;
  if (configuredKeys !== signature) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    configuredKeys = signature;
  }
  return publicKey;
};

const isConfigured = () => Boolean(getPublicKey());

const sendPushToUsers = async (notifications, pushClient = webpush) => {
  if (!isConfigured()) return;
  const recipients = notifications.filter((notification) => notification?.userId && notification.title);
  if (!recipients.length) return;
  const recipientIds = [...new Set(recipients.map((notification) => String(notification.userId)))];
  const subscriptions = await PushSubscription.find({ userId: { $in: recipientIds } }).lean();
  const subscriptionsByUser = new Map();
  for (const subscription of subscriptions) {
    const userId = String(subscription.userId);
    const current = subscriptionsByUser.get(userId) || [];
    current.push(subscription);
    subscriptionsByUser.set(userId, current);
  }

  await Promise.all(recipients.flatMap((notification) => {
    const userId = String(notification.userId);
    const payload = JSON.stringify({
      title: String(notification.title || 'SalonFlow update').slice(0, 120),
      body: String(notification.message || 'You have a new update.').slice(0, 180),
      url: '/#notifications',
      tag: `salonflow-${String(notification.id || notification._id || notification.bookingId || `${userId}-${Date.now()}`).slice(0, 100)}`,
    });
    return (subscriptionsByUser.get(userId) || []).map(async (subscription) => {
      try {
        await pushClient.sendNotification({
          endpoint: subscription.endpoint,
          keys: subscription.keys,
          expirationTime: subscription.expirationTime || null,
        }, payload, { TTL: 60 * 60, urgency: 'high' });
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          await PushSubscription.deleteOne({ _id: subscription._id });
          return;
        }
        console.error(`Web Push delivery failed for account ${userId}:`, error.message);
      }
    });
  }));
};

module.exports = { getPublicKey, isConfigured, sendPushToUsers };
