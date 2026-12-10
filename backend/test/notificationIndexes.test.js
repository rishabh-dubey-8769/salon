const test = require('node:test');
const assert = require('node:assert/strict');
const Notification = require('../models/notification');
const { ensureNotificationIndexes } = require('../utils/notificationIndexes');

test('notification index migration makes booking deduplication partial', async () => {
  const originals = {
    indexes: Notification.collection.indexes,
    dropIndex: Notification.collection.dropIndex,
    createIndexes: Notification.createIndexes,
  };
  const dropped = [];
  let createdIndexes = 0;
  Notification.collection.indexes = async () => [
    { name: '_id_', key: { _id: 1 } },
    {
      name: 'userId_1_bookingId_1_type_1',
      key: { userId: 1, bookingId: 1, type: 1 },
      unique: true,
    },
  ];
  Notification.collection.dropIndex = async (name) => { dropped.push(name); };
  Notification.createIndexes = async () => { createdIndexes += 1; };

  try {
    await ensureNotificationIndexes();
    assert.deepEqual(dropped, ['userId_1_bookingId_1_type_1']);
    assert.equal(createdIndexes, 1);
  } finally {
    Notification.collection.indexes = originals.indexes;
    Notification.collection.dropIndex = originals.dropIndex;
    Notification.createIndexes = originals.createIndexes;
  }
});

test('announcement notifications have a partial unique recipient deduplication index', () => {
  const announcementIndex = Notification.schema.indexes().find(([fields, options]) =>
    fields.userId === 1 &&
    fields.announcementId === 1 &&
    options.unique &&
    options.partialFilterExpression?.announcementId?.$exists === true
  );
  assert.ok(announcementIndex);
});
