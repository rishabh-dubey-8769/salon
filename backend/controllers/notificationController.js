const mongoose = require('mongoose');
const Notification = require('../models/notification');
const User = require('../models/user');

const NOTIFICATION_RETENTION_DAYS = 30;
const allowedAudiences = new Map([
  ['customers', ['user']],
  ['salon_owners', ['owner']],
  ['both', ['user', 'owner']],
]);

const getNotifications = async (req, res, next) => {
  try {
    const notifications = await Notification.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const [unreadResult] = await Notification.aggregate([
      { $match: { userId: req.user._id, readAt: null } },
      { $count: 'count' },
    ]);
    return res.json({
      success: true,
      notifications: notifications.map(({ _id, userId, bookingId, ...notification }) => ({
        ...notification,
        id: _id.toString(),
        ...(bookingId ? { bookingId: bookingId.toString() } : {}),
      })),
      unreadCount: unreadResult?.count || 0,
    });
  } catch (error) {
    return next(error);
  }
};

const sendAdminBroadcastNotification = async (req, res, next) => {
  try {
    const roles = allowedAudiences.get(req.body?.audience);
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!roles) {
      return res.status(400).json({ success: false, message: 'Choose customers, salon owners, or both as the audience.' });
    }
    if (!message || message.length > 2000) {
      return res.status(400).json({ success: false, message: 'The notification must be between 1 and 2000 characters.' });
    }

    const recipients = await User.find({ role: { $in: roles } }).select('_id').lean();
    const expiresAt = new Date(Date.now() + NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    for (let offset = 0; offset < recipients.length; offset += 500) {
      const batch = recipients.slice(offset, offset + 500).map(({ _id }) => ({
        userId: _id,
        type: 'admin_broadcast',
        title: 'Message from SalonFlow admin',
        message,
        expiresAt,
      }));
      await Notification.insertMany(batch, { ordered: true });
    }
    return res.status(201).json({
      success: true,
      recipientCount: recipients.length,
      message: recipients.length
        ? `Notification sent to ${recipients.length} account${recipients.length === 1 ? '' : 's'}.`
        : 'No accounts matched the selected audience.',
    });
  } catch (error) {
    return next(error);
  }
};

const markNotificationRead = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification.' });
    }
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      { $set: { readAt: new Date() } },
      { new: true }
    );
    if (!notification) return res.status(404).json({ success: false, message: 'Notification not found.' });
    return res.json({ success: true, message: 'Notification marked as read.' });
  } catch (error) {
    return next(error);
  }
};

const markAllNotificationsRead = async (req, res, next) => {
  try {
    await Notification.updateMany(
      { userId: req.user._id, readAt: null },
      { $set: { readAt: new Date() } }
    );
    return res.json({ success: true, message: 'Notifications marked as read.' });
  } catch (error) {
    return next(error);
  }
};

const getUnreadNotificationCount = async (req, res, next) => {
  try {
    const unreadCount = await Notification.countDocuments({ userId: req.user._id, readAt: null });
    return res.json({ success: true, unreadCount });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  getUnreadNotificationCount,
  sendAdminBroadcastNotification,
};
