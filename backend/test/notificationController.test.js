const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Notification = require('../models/notification');
const User = require('../models/user');
const Booking = require('../models/booking');
const {
  getNotifications,
  setNotificationStar,
  getNotificationPosition,
  getUnreadNotificationCount,
  sendAdminBroadcastNotification,
  getRecentAdminBroadcasts,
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
  const originals = {
    find: Notification.find,
    aggregate: Notification.aggregate,
    bookingFind: Booking.find,
  };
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
    Booking.find = originals.bookingFind;
  }
});

test('admin notifications are returned in pages', async () => {
  const originals = {
    bookingFind: Booking.find,
    notificationFind: Notification.find,
    notificationAggregate: Notification.aggregate,
    notificationCountDocuments: Notification.countDocuments,
  };
  const adminId = new mongoose.Types.ObjectId();
  const notificationId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const queryCalls = [];
  Booking.find = () => ({
    sort() { return this; },
    limit() { return this; },
    populate() { return this; },
    lean: async () => [],
  });
  Notification.find = (filter) => {
    const call = { filter, skip: 0, limit: 0 };
    queryCalls.push(call);
    return {
      sort() { return this; },
      skip(value) { call.skip = value; return this; },
      limit(value) { call.limit = value; return this; },
      select() { return this; },
      lean: async () => call.skip
        ? [{
          _id: notificationId,
          userId: adminId,
          bookingId,
          type: 'booking_created',
          createdAt: new Date(),
        }]
        : [],
    };
  };
  Notification.aggregate = async () => [];
  Notification.countDocuments = async (filter) => {
    assert.equal(filter.userId, adminId);
    return 45;
  };

  try {
    const response = createResponse();
    let forwardedError;
    await getNotifications(
      { user: { _id: adminId, role: 'admin' }, query: { page: '2', limit: '10' } },
      response,
      (error) => { forwardedError = error; }
    );

    assert.equal(forwardedError, undefined);
    assert.equal(response.body.notifications[0].id, notificationId.toString());
    assert.deepEqual(response.body.pagination, {
      page: 2,
      limit: 10,
      total: 45,
      pages: 5,
      hasPreviousPage: true,
      hasNextPage: true,
    });
    assert.equal(queryCalls[1].skip, 10);
    assert.equal(queryCalls[1].limit, 10);
  } finally {
    Booking.find = originals.bookingFind;
    Notification.find = originals.notificationFind;
    Notification.aggregate = originals.notificationAggregate;
    Notification.countDocuments = originals.notificationCountDocuments;
  }
});

test('customer notification reads return only the six newest records and delete older ones', async () => {
  const originals = {
    bookingFind: Booking.find,
    notificationFind: Notification.find,
    notificationDeleteMany: Notification.deleteMany,
    notificationAggregate: Notification.aggregate,
  };
  const userId = new mongoose.Types.ObjectId();
  const records = Array.from({ length: 8 }, (_, index) => ({
    _id: new mongoose.Types.ObjectId(),
    userId,
    type: 'admin_broadcast',
    title: `Update ${index}`,
    message: `Message ${index}`,
    createdAt: new Date(Date.now() - index * 1000),
  }));
  const queryLimits = [];
  let deletedOldRecords;
  Booking.find = () => ({
    sort() { return this; },
    limit() { return this; },
    lean: async () => [],
  });
  Notification.find = () => {
    let limit = 0;
    return {
      sort() { return this; },
      limit(value) { limit = value; queryLimits.push(value); return this; },
      select() { return this; },
      lean: async () => records.slice(0, limit),
    };
  };
  Notification.deleteMany = async () => {
    deletedOldRecords = true;
    return { deletedCount: 2 };
  };
  Notification.aggregate = async () => [];

  try {
    const response = createResponse();
    let forwardedError;
    await getNotifications(
      { user: { _id: userId, role: 'user' }, query: {} },
      response,
      (error) => { forwardedError = error; }
    );
    assert.equal(forwardedError, undefined);
    assert.equal(response.body.notifications.length, 6);
    assert.deepEqual(queryLimits, [7, 6]);
    assert.equal(deletedOldRecords, true);
    assert.equal(Object.hasOwn(response.body, 'pagination'), false);
  } finally {
    Booking.find = originals.bookingFind;
    Notification.find = originals.notificationFind;
    Notification.deleteMany = originals.notificationDeleteMany;
    Notification.aggregate = originals.notificationAggregate;
  }
});

test('admin broadcasts create unread notifications only for the selected roles', async () => {
  const originals = {
    find: User.find,
    findById: User.findById,
    findOneAndUpdate: User.findOneAndUpdate,
    insertMany: Notification.insertMany,
    notificationFind: Notification.find,
  };
  const customers = [
    { _id: new mongoose.Types.ObjectId(), role: 'user' },
    { _id: new mongoose.Types.ObjectId(), role: 'user' },
  ];
  const inserts = [];
  const savedBroadcasts = [];
  const historySliceLimits = [];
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
  Notification.find = () => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => [],
  });
  User.findOneAndUpdate = (_filter, update) => {
    const historyUpdate = update.$push.adminBroadcastHistory;
    historySliceLimits.push(historyUpdate.$slice);
    savedBroadcasts.push({
      _id: new mongoose.Types.ObjectId(),
      ...historyUpdate.$each[0],
    });
    savedBroadcasts.sort((first, second) =>
      new Date(second.sentAt).getTime() - new Date(first.sentAt).getTime() ||
      String(second._id).localeCompare(String(first._id))
    );
    savedBroadcasts.splice(5);
    return {
      select() { return this; },
      lean: async () => ({ adminBroadcastHistory: [...savedBroadcasts] }),
    };
  };

  try {
    const adminId = new mongoose.Types.ObjectId();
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
      user: { _id: adminId },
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
    assert.equal(response.body.recentBroadcasts.length, 1);
    assert.equal(response.body.recentBroadcasts[0].message, 'Service update');
    assert.equal(historySliceLimits[0], 5);
    assert.equal(response.body.recentBroadcasts[0].customerCount, 2);
    assert.equal(response.body.recentBroadcasts[0].salonOwnerCount, 0);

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
      user: { _id: adminId },
      body: { audience: 'admins', message: 'Not allowed' },
    }, invalidResponse, (error) => { forwardedError = error; });
    assert.equal(invalidResponse.statusCode, 400);
    assert.match(invalidResponse.body.message, /audience/i);
    assert.equal(inserts.length, 1);

    await sendAdminBroadcastNotification({
      user: { _id: adminId },
      body: { audience: 'both', message: 'Shared update' },
    }, createResponse(), (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.deepEqual(recipientQuery.role.$in, ['user', 'owner']);
    assert.equal(inserts.length, 2);

    for (let index = 0; index < 5; index += 1) {
      await sendAdminBroadcastNotification({
        user: { _id: adminId },
        body: { audience: 'both', message: `Later update ${index}` },
      }, createResponse(), (error) => { forwardedError = error; });
      assert.equal(forwardedError, undefined);
    }
    assert.equal(savedBroadcasts.length, 5);

    User.findById = () => ({
      select() {
        return {
          lean: async () => ({ adminBroadcastHistory: [...savedBroadcasts].reverse() }),
        };
      },
    });
    const latestResponse = createResponse();
    await getRecentAdminBroadcasts({ user: { _id: adminId } }, latestResponse, (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(latestResponse.body.broadcasts.length, 5);
    assert.equal(latestResponse.body.broadcasts[0].message, 'Later update 4');
    assert.equal(latestResponse.body.broadcasts[4].message, 'Later update 0');
  } finally {
    User.find = originals.find;
    User.findById = originals.findById;
    User.findOneAndUpdate = originals.findOneAndUpdate;
    Notification.insertMany = originals.insertMany;
    Notification.find = originals.notificationFind;
  }
});

test('notification reads support messages that are not tied to a booking', async () => {
  const originals = {
    find: Notification.find,
    aggregate: Notification.aggregate,
    bookingFind: Booking.find,
  };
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
  Booking.find = () => ({
    sort() { return this; },
    limit() { return this; },
    lean: async () => [],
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
    Booking.find = originals.bookingFind;
  }
});

test('notification reads backfill pending UPI notices for customers and admins', async () => {
  const originals = {
    bookingFind: Booking.find,
    notificationFind: Notification.find,
    notificationAggregate: Notification.aggregate,
    notificationUpdateOne: Notification.updateOne,
    notificationCountDocuments: Notification.countDocuments,
    userFind: User.find,
  };
  const customerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const bookingId = new mongoose.Types.ObjectId();
  const booking = {
    _id: bookingId,
    userId: { _id: customerId, name: 'Ranjith', uid: 'C123456789012345678901234' },
    salonSnapshot: { name: 'Amit Salon' },
    services: [{ name: 'Haircut', price: 76, durationMinutes: 30 }],
    total: 76,
    paymentAmount: 1,
    paymentMethod: 'upi_manual',
    paymentStatus: 'pending',
    status: 'pending_payment',
    createdAt: new Date(),
  };
  const storedNotifications = [];
  Booking.find = () => ({
    sort() { return this; },
    limit() { return this; },
    populate() { return this; },
    lean: async () => [booking],
  });
  Notification.find = (filter) => ({
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => {
      if (filter.bookingId?.$in) {
        return storedNotifications.filter((item) =>
          filter.bookingId.$in.some((id) => id.toString() === item.bookingId.toString()) &&
          filter.type.$in.includes(item.type) &&
          item.userId.toString() === filter.userId.toString()
        );
      }
      return storedNotifications
        .filter((item) => item.userId.toString() === filter.userId.toString())
        .sort((left, right) => right.createdAt - left.createdAt);
    },
  });
  Notification.aggregate = async (pipeline) => {
    const userId = pipeline[0].$match.userId;
    const count = storedNotifications.filter((item) =>
      item.userId.toString() === userId.toString() && !item.readAt
    ).length;
    return count ? [{ count }] : [];
  };
  Notification.countDocuments = async (filter) => storedNotifications.filter((item) =>
    item.userId.toString() === filter.userId.toString() && !item.readAt
  ).length;
  Notification.updateOne = async (filter, update) => {
    storedNotifications.push({
      _id: new mongoose.Types.ObjectId(),
      userId: filter.userId,
      bookingId: filter.bookingId,
      ...update.$setOnInsert,
      createdAt: new Date(),
      readAt: null,
    });
    return { upsertedCount: 1 };
  };
  User.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: adminId }],
  });

  try {
    const customerResponse = createResponse();
    let forwardedError;
    await getNotifications({ user: { _id: customerId, role: 'user' } }, customerResponse, (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(customerResponse.body.notifications[0].type, 'upi_reference_required');
    assert.equal(customerResponse.body.notifications[0].bookingId, bookingId.toString());

    const adminResponse = createResponse();
    await getNotifications(
      { user: { _id: adminId, role: 'admin' }, query: {} },
      adminResponse,
      (error) => { forwardedError = error; }
    );
    assert.equal(forwardedError, undefined);
    assert.equal(adminResponse.body.notifications[0].type, 'booking_created');
    assert.equal(adminResponse.body.notifications[0].details.customerName, 'Ranjith');
    assert.equal(storedNotifications.length, 2);

    const unreadCountResponse = createResponse();
    await getUnreadNotificationCount(
      { user: { _id: adminId, role: 'admin' } },
      unreadCountResponse,
      (error) => { forwardedError = error; }
    );
    assert.equal(forwardedError, undefined);
    assert.equal(unreadCountResponse.body.unreadCount, 1);
    assert.equal(storedNotifications.length, 2);
  } finally {
    Booking.find = originals.bookingFind;
    Notification.find = originals.notificationFind;
    Notification.aggregate = originals.notificationAggregate;
    Notification.updateOne = originals.notificationUpdateOne;
    Notification.countDocuments = originals.notificationCountDocuments;
    User.find = originals.userFind;
  }
});

test('only admins can star their own notifications and unstar without deleting them', async () => {
  const originalFindOneAndUpdate = Notification.findOneAndUpdate;
  const adminId = new mongoose.Types.ObjectId();
  const notificationId = new mongoose.Types.ObjectId();
  const updates = [];
  Notification.findOneAndUpdate = (filter, update) => {
    updates.push({ filter, update });
    return {
      select: async () => ({
        _id: notificationId,
        starredAt: update.$set?.starredAt,
      }),
    };
  };

  try {
    const starResponse = createResponse();
    await setNotificationStar({
      user: { _id: adminId, role: 'admin' },
      params: { id: notificationId.toString() },
      body: { starred: true },
    }, starResponse, (error) => { throw error; });
    assert.equal(starResponse.body.success, true);
    assert.equal(starResponse.body.starred, true);
    assert.equal(updates[0].filter.userId, adminId);
    assert.ok(updates[0].update.$set.starredAt instanceof Date);

    const unstarResponse = createResponse();
    await setNotificationStar({
      user: { _id: adminId, role: 'admin' },
      params: { id: notificationId.toString() },
      body: { starred: false },
    }, unstarResponse, (error) => { throw error; });
    assert.equal(unstarResponse.body.success, true);
    assert.equal(unstarResponse.body.starred, false);
    assert.deepEqual(updates[1].update, { $unset: { starredAt: 1 } });

    const deniedResponse = createResponse();
    await setNotificationStar({
      user: { _id: new mongoose.Types.ObjectId(), role: 'user' },
      params: { id: notificationId.toString() },
      body: { starred: true },
    }, deniedResponse, (error) => { throw error; });
    assert.equal(deniedResponse.statusCode, 403);
    assert.equal(updates.length, 2);
  } finally {
    Notification.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test('starred admin notifications are sorted by star time and paginated', async () => {
  const originals = {
    bookingFind: Booking.find,
    notificationFind: Notification.find,
    notificationAggregate: Notification.aggregate,
    notificationCountDocuments: Notification.countDocuments,
  };
  const adminId = new mongoose.Types.ObjectId();
  const notificationId = new mongoose.Types.ObjectId();
  const queryCalls = [];
  Booking.find = () => ({
    sort() { return this; },
    limit() { return this; },
    populate() { return this; },
    lean: async () => [],
  });
  Notification.find = (filter) => {
    const call = { filter, skip: 0, limit: 0, sort: null };
    queryCalls.push(call);
    return {
      sort(value) { call.sort = value; return this; },
      skip(value) { call.skip = value; return this; },
      limit(value) { call.limit = value; return this; },
      select() { return this; },
      lean: async () => (filter.starredAt
        ? [{
          _id: notificationId,
          userId: adminId,
          type: 'admin_broadcast',
          starredAt: new Date(),
          createdAt: new Date(),
        }]
        : []),
    };
  };
  Notification.aggregate = async () => [];
  Notification.countDocuments = async (filter) => {
    assert.deepEqual(filter.starredAt, { $exists: true });
    return 45;
  };

  try {
    const response = createResponse();
    await getNotifications(
      { user: { _id: adminId, role: 'admin' }, query: { view: 'starred', page: '2', limit: '10' } },
      response,
      (error) => { throw error; }
    );
    assert.equal(response.body.view, 'starred');
    assert.equal(response.body.notifications[0].id, notificationId.toString());
    assert.deepEqual(queryCalls[1].sort, { starredAt: -1, _id: -1 });
    assert.deepEqual(queryCalls[1].filter.starredAt, { $exists: true });
    assert.equal(queryCalls[1].skip, 10);
    assert.equal(queryCalls[1].limit, 10);
    assert.equal(response.body.pagination.total, 45);
  } finally {
    Booking.find = originals.bookingFind;
    Notification.find = originals.notificationFind;
    Notification.aggregate = originals.notificationAggregate;
    Notification.countDocuments = originals.notificationCountDocuments;
  }
});

test('starred notification references resolve to their page in the general list', async () => {
  const originals = {
    notificationFindOne: Notification.findOne,
    notificationCountDocuments: Notification.countDocuments,
  };
  const adminId = new mongoose.Types.ObjectId();
  const notificationId = new mongoose.Types.ObjectId();
  const createdAt = new Date();
  let scopedFilter;
  let positionFilter;
  Notification.findOne = (filter) => {
    scopedFilter = filter;
    return {
      select() {
        return {
          lean: async () => ({ _id: notificationId, createdAt }),
        };
      },
    };
  };
  Notification.countDocuments = async (filter) => {
    positionFilter = filter;
    return 27;
  };

  try {
    const response = createResponse();
    await getNotificationPosition({
      user: { _id: adminId, role: 'admin' },
      params: { id: notificationId.toString() },
      query: { limit: '10' },
    }, response, (error) => { throw error; });
    assert.equal(scopedFilter.userId, adminId);
    assert.deepEqual(scopedFilter.starredAt, { $exists: true });
    assert.equal(positionFilter.userId, adminId);
    assert.deepEqual(response.body, { success: true, page: 3, index: 7, limit: 10 });
  } finally {
    Notification.findOne = originals.notificationFindOne;
    Notification.countDocuments = originals.notificationCountDocuments;
  }
});
