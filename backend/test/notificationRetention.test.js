const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Notification = require('../models/notification');
const User = require('../models/user');
const {
  pruneNotificationHistory,
  pruneNotificationHistoryForRole,
  pruneAllNotificationHistories,
} = require('../utils/notificationRetention');

test('notification retention deletes records older than the configured customer and admin limits', async () => {
  const originals = { find: Notification.find, deleteMany: Notification.deleteMany };
  const userId = new mongoose.Types.ObjectId();
  const records = [];
  let queriedLimit;
  const deletedFilters = [];
  Notification.find = (filter) => ({
    sort() { return this; },
    limit(value) {
      queriedLimit = value;
      return this;
    },
    select() { return this; },
    lean: async () => records
      .filter((record) => record.userId.toString() === filter.userId.toString())
      .slice(0, queriedLimit),
  });
  Notification.deleteMany = async (filter) => {
    deletedFilters.push(filter);
    return { deletedCount: 1 };
  };

  try {
    for (let index = 0; index < 7; index += 1) {
      records.push({
        _id: new mongoose.Types.ObjectId(),
        userId,
        createdAt: new Date(Date.now() - index * 1000),
      });
    }
    assert.equal(await pruneNotificationHistoryForRole({ _id: userId, role: 'user' }), 1);
    assert.equal(queriedLimit, 7);
    assert.equal(deletedFilters[0].userId.toString(), userId.toString());

    records.length = 0;
    for (let index = 0; index < 201; index += 1) {
      records.push({
        _id: new mongoose.Types.ObjectId(),
        userId,
        createdAt: new Date(Date.now() - index * 1000),
      });
    }
    assert.equal(await pruneNotificationHistoryForRole({ _id: userId, role: 'admin' }), 1);
    assert.equal(queriedLimit, 201);
    assert.equal(deletedFilters.length, 2);
  } finally {
    Notification.find = originals.find;
    Notification.deleteMany = originals.deleteMany;
  }
});

test('startup retention migration prunes customers and admins but leaves salon owners unchanged', async () => {
  const originals = {
    notificationDistinct: Notification.distinct,
    notificationFind: Notification.find,
    notificationDeleteMany: Notification.deleteMany,
    userFind: User.find,
  };
  const customerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const userIds = [customerId, adminId, ownerId];
  const records = new Map([
    [customerId.toString(), Array.from({ length: 7 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(),
      userId: customerId,
      createdAt: new Date(Date.now() - index * 1000),
    }))],
    [adminId.toString(), Array.from({ length: 201 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(),
      userId: adminId,
      createdAt: new Date(Date.now() - index * 1000),
    }))],
    [ownerId.toString(), Array.from({ length: 8 }, (_, index) => ({
      _id: new mongoose.Types.ObjectId(),
      userId: ownerId,
      createdAt: new Date(Date.now() - index * 1000),
    }))],
  ]);
  const queries = [];
  const deletions = [];
  Notification.distinct = async () => userIds;
  User.find = () => ({
    select() { return this; },
    lean: async () => [
      { _id: customerId, role: 'user' },
      { _id: adminId, role: 'admin' },
      { _id: ownerId, role: 'owner' },
    ],
  });
  Notification.find = (filter) => {
    let limit = 0;
    return {
      sort() { return this; },
      limit(value) { limit = value; return this; },
      select() { return this; },
      lean: async () => {
        queries.push({ userId: filter.userId.toString(), limit });
        return (records.get(filter.userId.toString()) || []).slice(0, limit);
      },
    };
  };
  Notification.deleteMany = async (filter) => {
    deletions.push(filter.userId.toString());
    return { deletedCount: 1 };
  };

  try {
    await pruneAllNotificationHistories();
    assert.deepEqual(queries.map(({ userId, limit }) => ({ userId, limit })), [
      { userId: customerId.toString(), limit: 7 },
      { userId: adminId.toString(), limit: 201 },
    ]);
    assert.deepEqual(deletions, [customerId.toString(), adminId.toString()]);
  } finally {
    Notification.distinct = originals.notificationDistinct;
    Notification.find = originals.notificationFind;
    Notification.deleteMany = originals.notificationDeleteMany;
    User.find = originals.userFind;
  }
});
