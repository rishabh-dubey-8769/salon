const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Notification = require('../models/notification');
const User = require('../models/user');
const {
  getNotifications,
  sendAdminBroadcastNotification,
} = require('../controllers/notificationController');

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

test('notification reads stay recipient-scoped and return booking details', async () => {
  const originals = { find: Notification.find, aggregate: Notification.aggregate };
  const customerId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const notificationId = new mongoose.Types.ObjectId();
  const details = {
    salonName: 'Studio One',
    salonEmail: 'owner@example.test',
    salonPhone: '+15551234567',
    mapUrl: 'https://www.google.com/maps/search/?api=1&query=10%2C20',
    services: [{ name: 'Trim', price: 35, durationMinutes: 30 }],
    total: 35,
    queuePosition: 2,
    peopleAhead: 1,
    estimatedWaitMinutes: 12,
  };
  let queriedUserId;
  Notification.find = (filter) => {
    queriedUserId = filter.userId;
    return {
      sort() { return this; },
      limit() { return this; },
      lean: async () => [{
        _id: notificationId,
        userId: customerId,
        bookingId,
        type: 'turn_approaching',
        details,
        createdAt: new Date(),
      }],
    };
  };
  Notification.aggregate = async (pipeline) => {
    assert.equal(pipeline[0].$match.userId, customerId);
    return [{ count: 1 }];
  };

  try {
    const response = {
      json(body) {
        this.body = body;
        return this;
      },
    };
    let forwardedError;
    await getNotifications({ user: { _id: customerId } }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(queriedUserId, customerId);
    assert.equal(response.body.notifications[0].bookingId, bookingId.toString());
    assert.deepEqual(response.body.notifications[0].details, details);
    assert.equal(response.body.unreadCount, 1);
  } finally {
    Notification.find = originals.find;
    Notification.aggregate = originals.aggregate;
  }
});

test('admin broadcasts create unread notifications only for the selected roles', async () => {
  const originals = { find: User.find, insertMany: Notification.insertMany };
  const customers = [{ _id: new mongoose.Types.ObjectId() }, { _id: new mongoose.Types.ObjectId() }];
  const inserts = [];
  let recipientQuery;
  User.find = (query) => {
    recipientQuery = query;
    return {
      select() { return this; },
      lean: async () => customers,
    };
  };
  Notification.insertMany = async (documents, options) => {
    inserts.push({ documents, options });
    return documents;
  };

  try {
    const response = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    let forwardedError;
    await sendAdminBroadcastNotification({
      body: { audience: 'customers', message: '  Service update  ' },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 201);
    assert.deepEqual(recipientQuery.role.$in, ['user']);
    assert.equal(response.body.recipientCount, 2);
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].documents[0].type, 'admin_broadcast');
    assert.equal(inserts[0].documents[0].message, 'Service update');
    assert.equal(inserts[0].documents[0].title, 'Message from SalonFlow admin');
    assert.equal(Object.hasOwn(inserts[0].documents[0], 'bookingId'), false);

    const invalidResponse = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };
    await sendAdminBroadcastNotification({
      body: { audience: 'admins', message: 'Not allowed' },
    }, invalidResponse, (error) => { forwardedError = error; });
    assert.equal(invalidResponse.statusCode, 400);
    assert.match(invalidResponse.body.message, /audience/i);
    assert.equal(inserts.length, 1);

    await sendAdminBroadcastNotification({
      body: { audience: 'both', message: 'Shared update' },
    }, createResponse(), (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.deepEqual(recipientQuery.role.$in, ['user', 'owner']);
    assert.equal(inserts.length, 2);
  } finally {
    User.find = originals.find;
    Notification.insertMany = originals.insertMany;
  }
});

test('notification reads support messages that are not tied to a booking', async () => {
  const originals = { find: Notification.find, aggregate: Notification.aggregate };
  const userId = new mongoose.Types.ObjectId();
  Notification.find = () => ({
    sort() { return this; },
    limit() { return this; },
    lean: async () => [{
      _id: new mongoose.Types.ObjectId(),
      userId,
      type: 'admin_broadcast',
      title: 'Message from SalonFlow admin',
      message: 'Service update',
      createdAt: new Date(),
    }],
  });
  Notification.aggregate = async () => [];

  try {
    const response = {
      json(body) {
        this.body = body;
        return this;
      },
    };
    let forwardedError;
    await getNotifications({ user: { _id: userId } }, response, (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(response.body.notifications[0].type, 'admin_broadcast');
    assert.equal(Object.hasOwn(response.body.notifications[0], 'bookingId'), false);
  } finally {
    Notification.find = originals.find;
    Notification.aggregate = originals.aggregate;
  }
});
