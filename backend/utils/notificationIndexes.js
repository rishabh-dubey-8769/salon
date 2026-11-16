const Notification = require('../models/notification');

const ensureNotificationIndexes = async () => {
  let indexes;
  try {
    indexes = await Notification.collection.indexes();
  } catch (error) {
    if (error.code !== 26 && error.codeName !== 'NamespaceNotFound') throw error;
    indexes = [];
  }
  const bookingDedupeIndex = indexes.find((index) =>
    index.key?.userId === 1 &&
    index.key?.bookingId === 1 &&
    index.key?.type === 1 &&
    index.unique
  );
  if (bookingDedupeIndex && bookingDedupeIndex.partialFilterExpression?.bookingId?.$exists !== true) {
    await Notification.collection.dropIndex(bookingDedupeIndex.name);
  }
  await Notification.createIndexes();
};

module.exports = { ensureNotificationIndexes };
