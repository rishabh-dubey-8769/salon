const Notification = require('../models/notification');
const User = require('../models/user');

const CUSTOMER_NOTIFICATION_LIMIT = 6;
const ADMIN_NOTIFICATION_LIMIT = 200;
const CUSTOMER_ROLES = new Set(['user', 'customer']);

const pruneNotificationHistory = async (userId, keepCount) => {
  const newestNotifications = await Notification.find({ userId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(keepCount + 1)
    .select('_id createdAt')
    .lean();
  if (newestNotifications.length <= keepCount) return 0;

  const oldestRetained = newestNotifications[keepCount - 1];
  const result = await Notification.deleteMany({
    userId,
    $or: [
      { createdAt: { $exists: false } },
      { createdAt: { $lt: oldestRetained.createdAt } },
      { createdAt: oldestRetained.createdAt, _id: { $lt: oldestRetained._id } },
    ],
  });
  return result.deletedCount || 0;
};

const pruneNotificationHistoryForRole = async (user) => {
  if (user.role === 'admin') {
    return pruneNotificationHistory(user._id, ADMIN_NOTIFICATION_LIMIT);
  }
  if (CUSTOMER_ROLES.has(user.role)) {
    return pruneNotificationHistory(user._id, CUSTOMER_NOTIFICATION_LIMIT);
  }
  return 0;
};

const pruneNotificationHistories = async (userIds, keepCount) => {
  const uniqueIds = [...new Set(userIds.map((userId) => userId.toString()))];
  for (let offset = 0; offset < uniqueIds.length; offset += 25) {
    await Promise.all(uniqueIds.slice(offset, offset + 25).map((userId) =>
      pruneNotificationHistory(userId, keepCount)
    ));
  }
};

const pruneAllNotificationHistories = async () => {
  const userIds = await Notification.distinct('userId');
  if (!userIds.length) return;

  const users = await User.find({
    _id: { $in: userIds },
    role: { $in: ['user', 'customer', 'admin'] },
  }).select('_id role').lean();
  await pruneNotificationHistories(
    users.filter((user) => CUSTOMER_ROLES.has(user.role)).map(({ _id }) => _id),
    CUSTOMER_NOTIFICATION_LIMIT
  );
  await pruneNotificationHistories(
    users.filter((user) => user.role === 'admin').map(({ _id }) => _id),
    ADMIN_NOTIFICATION_LIMIT
  );
};

module.exports = {
  CUSTOMER_NOTIFICATION_LIMIT,
  ADMIN_NOTIFICATION_LIMIT,
  pruneNotificationHistory,
  pruneNotificationHistoryForRole,
  pruneNotificationHistories,
  pruneAllNotificationHistories,
};
