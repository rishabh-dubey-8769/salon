const test = require('node:test');
const assert = require('node:assert/strict');
const webpush = require('web-push');
const Notification = require('../models/notification');
const PushSubscription = require('../models/pushSubscription');
const { getPushConfig, getPushStatus, savePushSubscription, removePushSubscription } = require('../controllers/pushController');
const { sendPushToUsers } = require('../utils/webPush');

const createResponse = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test('push API exposes only the public key and manages validated account subscriptions', async () => {
  const originals = {
    publicKey: process.env.PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.PUSH_VAPID_PRIVATE_KEY,
    subject: process.env.PUSH_VAPID_SUBJECT,
    updateOne: PushSubscription.updateOne,
    exists: PushSubscription.exists,
    deleteOne: PushSubscription.deleteOne,
  };
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = 'mailto:push@example.com';
  let saved;
  let removed;
  PushSubscription.updateOne = async (...args) => { saved = args; return { upsertedCount: 1 }; };
  PushSubscription.exists = async () => true;
  PushSubscription.deleteOne = async (query) => { removed = query; return { deletedCount: 1 }; };

  try {
    const configResponse = createResponse();
    getPushConfig({}, configResponse);
    assert.equal(configResponse.body.enabled, true);
    assert.equal(configResponse.body.publicKey, keys.publicKey);
    assert.equal(Object.hasOwn(configResponse.body, 'privateKey'), false);

    const saveResponse = createResponse();
    await savePushSubscription({
      user: { _id: 'owner-id' },
      body: {
        endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id',
        keys: { p256dh: 'public_key-123', auth: 'auth_key-123' },
      },
    }, saveResponse, (error) => { throw error; });
    assert.equal(saveResponse.statusCode, 200);
    assert.deepEqual(saved[0], { endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id' });
    assert.equal(saved[1].$set.userId, 'owner-id');

    const invalidResponse = createResponse();
    await savePushSubscription({
      user: { _id: 'owner-id' },
      body: { endpoint: 'http://127.0.0.1/private', keys: { p256dh: 'x', auth: 'y' } },
    }, invalidResponse, (error) => { throw error; });
    assert.equal(invalidResponse.statusCode, 400);

    const statusResponse = createResponse();
    await getPushStatus({
      user: { _id: 'owner-id' },
      query: { endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id' },
    }, statusResponse, (error) => { throw error; });
    assert.equal(statusResponse.body.subscribed, true);

    const removeResponse = createResponse();
    await removePushSubscription({
      user: { _id: 'owner-id' },
      body: { endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id' },
    }, removeResponse, (error) => { throw error; });
    assert.deepEqual(removed, { userId: 'owner-id', endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id' });
  } finally {
    process.env.PUSH_VAPID_PUBLIC_KEY = originals.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = originals.privateKey;
    process.env.PUSH_VAPID_SUBJECT = originals.subject;
    PushSubscription.updateOne = originals.updateOne;
    PushSubscription.exists = originals.exists;
    PushSubscription.deleteOne = originals.deleteOne;
  }
});

test('push deliveries target subscribed accounts and avoid embedding booking details', async () => {
  const originals = {
    publicKey: process.env.PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.PUSH_VAPID_PRIVATE_KEY,
    subject: process.env.PUSH_VAPID_SUBJECT,
    find: PushSubscription.find,
  };
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = 'mailto:push@example.com';
  let query;
  const deliveries = [];
  PushSubscription.find = (filter) => {
    query = filter;
    return {
      lean: async () => [{
        userId: 'customer-1',
        endpoint: 'https://fcm.googleapis.com/fcm/send/subscription-id',
        keys: { p256dh: 'public_key-123', auth: 'auth_key-123' },
      }],
    };
  };
  const pushClient = {
    sendNotification: async (subscription, payload, options) => {
      deliveries.push({ subscription, payload: JSON.parse(payload), options });
    },
  };

  try {
    await sendPushToUsers([
      {
        userId: 'customer-1',
        id: 'notification-1',
        title: 'Booking confirmed',
        message: 'Your booking is confirmed.',
        details: { upiReference: '1234567890' },
      },
      { userId: 'unsubscribed-user', title: 'No device', message: 'No delivery expected.' },
    ], pushClient);
    assert.deepEqual(query, { userId: { $in: ['customer-1', 'unsubscribed-user'] } });
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].payload.title, 'Booking confirmed');
    assert.equal(deliveries[0].payload.body, 'Your booking is confirmed.');
    assert.equal(deliveries[0].payload.url, '/#notifications');
    assert.equal(Object.hasOwn(deliveries[0].payload, 'details'), false);
    assert.equal(deliveries[0].options.TTL, 3600);

    await sendPushToUsers([{
      userId: 'customer-1',
      id: 'message-1',
      conversationId: '507f1f77bcf86cd799439011',
      title: 'New message from Salon Owner',
      message: 'Your message is ready.',
    }], pushClient);
    assert.equal(deliveries[1].payload.url, '/?conversationId=507f1f77bcf86cd799439011#messages');
    assert.equal(deliveries[1].payload.body, 'Your message is ready.');
  } finally {
    process.env.PUSH_VAPID_PUBLIC_KEY = originals.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = originals.privateKey;
    process.env.PUSH_VAPID_SUBJECT = originals.subject;
    PushSubscription.find = originals.find;
  }
});

test('notification upserts trigger device delivery but read-state updates do not', async () => {
  const originals = {
    publicKey: process.env.PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.PUSH_VAPID_PRIVATE_KEY,
    subject: process.env.PUSH_VAPID_SUBJECT,
    find: PushSubscription.find,
  };
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = 'mailto:push@example.com';
  let subscriptionQueries = 0;
  PushSubscription.find = () => {
    subscriptionQueries += 1;
    return { lean: async () => [] };
  };
  const postHook = Notification.schema.s.hooks._posts.get('updateOne')
    .find(({ fn }) => fn.name === 'sendUpdatedDeviceNotification');
  const context = {
    getUpdate: () => ({
      $setOnInsert: { title: 'Booking confirmed', message: 'A new booking update.' },
    }),
    getFilter: () => ({ userId: 'customer-1' }),
  };

  try {
    postHook.fn.call(context, { upsertedCount: 1, upsertedId: 'notification-1' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(subscriptionQueries, 1);

    const readUpdateContext = {
      getUpdate: () => ({ $set: { readAt: new Date() } }),
      getFilter: () => ({ userId: 'customer-1' }),
    };
    postHook.fn.call(readUpdateContext, { matchedCount: 1, upsertedCount: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(subscriptionQueries, 1);
  } finally {
    process.env.PUSH_VAPID_PUBLIC_KEY = originals.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = originals.privateKey;
    process.env.PUSH_VAPID_SUBJECT = originals.subject;
    PushSubscription.find = originals.find;
  }
});

test('new in-app notifications trigger device pushes for their recipients', async () => {
  const originals = {
    publicKey: process.env.PUSH_VAPID_PUBLIC_KEY,
    privateKey: process.env.PUSH_VAPID_PRIVATE_KEY,
    subject: process.env.PUSH_VAPID_SUBJECT,
    find: PushSubscription.find,
  };
  const keys = webpush.generateVAPIDKeys();
  process.env.PUSH_VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.PUSH_VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.PUSH_VAPID_SUBJECT = 'mailto:push@example.com';
  let subscriptionQueries = 0;
  PushSubscription.find = () => {
    subscriptionQueries += 1;
    return { lean: async () => [] };
  };
  const savedHook = Notification.schema.s.hooks._posts.get('save')
    .find(({ fn }) => fn.name === 'sendDeviceNotification');
  const insertedHook = Notification.schema.s.hooks._posts.get('insertMany')
    .find(({ fn }) => fn.name === 'sendDeviceNotifications');
  const notification = {
    userId: 'admin-1',
    title: 'Salon approval requested',
    message: 'A salon is awaiting review.',
  };

  try {
    savedHook.fn.call(notification, notification);
    await new Promise((resolve) => setImmediate(resolve));
    insertedHook.fn([notification]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(subscriptionQueries, 2);
  } finally {
    process.env.PUSH_VAPID_PUBLIC_KEY = originals.publicKey;
    process.env.PUSH_VAPID_PRIVATE_KEY = originals.privateKey;
    process.env.PUSH_VAPID_SUBJECT = originals.subject;
    PushSubscription.find = originals.find;
  }
});
