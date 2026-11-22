const mongoose = require('mongoose');
const Notification = require('../models/notification');
const User = require('../models/user');
const Booking = require('../models/booking');
const {
  createAdminBookingNotification,
  createCustomerUpiReferenceNotification,
  createAdminUpiReferenceNotification,
} = require('../utils/bookingNotifications');
const {
  CUSTOMER_NOTIFICATION_LIMIT,
  pruneNotificationHistoryForRole,
  pruneNotificationHistories,
} = require('../utils/notificationRetention');

const NOTIFICATION_RETENTION_DAYS = 30;
const ADMIN_BROADCAST_HISTORY_LIMIT = 5;
const allowedAudiences = new Map([
  ['customers', ['user']],
  ['salon_owners', ['owner']],
  ['both', ['user', 'owner']],
]);

const ensurePendingUpiNotifications = async (user) => {
  const isAdmin = user.role === 'admin';
  const isCustomer = ['user', 'customer'].includes(user.role);
  if (!isAdmin && !isCustomer) return;

  const filter = {
    paymentMethod: 'upi_manual',
    paymentStatus: 'pending',
    status: 'pending_payment',
    ...(!isAdmin ? { userId: user._id } : {}),
  };
  let bookingQuery = Booking.find(filter).sort({ createdAt: -1 }).limit(isAdmin ? 50 : 10);
  if (isAdmin) bookingQuery = bookingQuery.populate('userId', 'name uid');
  const bookings = await bookingQuery.lean();
  if (!bookings.length) return;

  const notificationTypes = isAdmin
    ? ['booking_created', 'upi_reference_submitted']
    : ['upi_reference_required'];
  const existingNotifications = await Notification.find({
    userId: user._id,
    bookingId: { $in: bookings.map((booking) => booking._id) },
    type: { $in: notificationTypes },
  }).select('bookingId type').lean();
  const existing = new Set(existingNotifications.map(({ bookingId, type }) => `${bookingId}:${type}`));
  const missing = bookings.filter((booking) => {
    if (isAdmin) {
      const type = booking.upiReference ? 'upi_reference_submitted' : 'booking_created';
      return !existing.has(`${booking._id}:${type}`);
    }
    return !booking.upiReference && !existing.has(`${booking._id}:upi_reference_required`);
  });

  await Promise.all(missing.map((booking) => {
    if (isAdmin && booking.upiReference) {
      return createAdminUpiReferenceNotification({
        booking,
        customer: booking.userId,
        upiReference: booking.upiReference,
      });
    }
    if (isAdmin) return createAdminBookingNotification({ booking, customer: booking.userId });
    return createCustomerUpiReferenceNotification({ booking, customer: user });
  }));
};

const getNotifications = async (req, res, next) => {
  try {
    await ensurePendingUpiNotifications(req.user);
    await pruneNotificationHistoryForRole(req.user);

    const isAdmin = req.user.role === 'admin';
    const isStarredView = req.query?.view === 'starred';
    if (isStarredView && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Starred notifications are available to administrators only.' });
    }
    const isCustomer = ['user', 'customer'].includes(req.user.role);
    const limit = isAdmin
      ? Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20))
      : isCustomer ? CUSTOMER_NOTIFICATION_LIMIT : 50;
    let page = isAdmin ? Math.max(1, Number.parseInt(req.query.page, 10) || 1) : 1;
    let total;
    let pages;
    if (isAdmin) {
      const countFilter = { userId: req.user._id };
      if (isStarredView) countFilter.starredAt = { $exists: true };
      total = await Notification.countDocuments(countFilter);
      pages = Math.ceil(total / limit);
      page = pages ? Math.min(page, pages) : 1;
    }

    const filter = { userId: req.user._id };
    if (isStarredView) filter.starredAt = { $exists: true };
    let notificationQuery = Notification.find(filter).sort(
      isStarredView ? { starredAt: -1, _id: -1 } : { createdAt: -1, _id: -1 }
    );
    const skip = isAdmin ? (page - 1) * limit : 0;
    if (skip) notificationQuery = notificationQuery.skip(skip);
    const notifications = await notificationQuery.limit(limit).lean();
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
      ...(isAdmin ? {
        pagination: {
          page,
          limit,
          total,
          pages,
          hasPreviousPage: page > 1,
          hasNextPage: page < pages,
        },
        view: isStarredView ? 'starred' : 'all',
      } : {}),
    });
  } catch (error) {
    return next(error);
  }
};

const setNotificationStar = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only administrators can star notifications.' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification.' });
    }
    if (typeof req.body?.starred !== 'boolean') {
      return res.status(400).json({ success: false, message: 'Choose whether to star or unstar this notification.' });
    }

    const update = req.body.starred
      ? { $set: { starredAt: new Date() } }
      : { $unset: { starredAt: 1 } };
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, userId: req.user._id },
      update,
      { new: true, runValidators: true }
    ).select('_id starredAt');
    if (!notification) return res.status(404).json({ success: false, message: 'Notification not found.' });
    return res.json({
      success: true,
      starred: Boolean(notification.starredAt),
      starredAt: notification.starredAt || null,
    });
  } catch (error) {
    return next(error);
  }
};

const getNotificationPosition = async (req, res, next) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only administrators can open starred notification references.' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification.' });
    }
    const notification = await Notification.findOne({
      _id: req.params.id,
      userId: req.user._id,
      starredAt: { $exists: true },
    }).select('_id createdAt').lean();
    if (!notification) return res.status(404).json({ success: false, message: 'Notification no longer exists.' });

    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const newerCount = await Notification.countDocuments({
      userId: req.user._id,
      $or: [
        { createdAt: { $gt: notification.createdAt } },
        { createdAt: notification.createdAt, _id: { $gt: notification._id } },
      ],
    });
    return res.json({
      success: true,
      page: Math.floor(newerCount / limit) + 1,
      index: newerCount % limit,
      limit,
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

    const recipients = await User.find({ role: { $in: roles } }).select('_id role').lean();
    const customerCount = recipients.filter((recipient) => recipient.role === 'user').length;
    const salonOwnerCount = recipients.filter((recipient) => recipient.role === 'owner').length;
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
    if (roles.includes('user')) {
      await pruneNotificationHistories(
        recipients.filter((recipient) => recipient.role === 'user').map(({ _id }) => _id),
        CUSTOMER_NOTIFICATION_LIMIT
      );
    }
    const updatedAdmin = await User.findOneAndUpdate(
      { _id: req.user._id, role: 'admin' },
      {
        $push: {
          adminBroadcastHistory: {
            $each: [{
              audience: req.body.audience,
              message,
              sentAt: new Date(),
              recipientCount: recipients.length,
              customerCount,
              salonOwnerCount,
            }],
            $sort: { sentAt: -1, _id: -1 },
            $slice: ADMIN_BROADCAST_HISTORY_LIMIT,
          },
        },
      },
      { new: true, runValidators: true }
    ).select('+adminBroadcastHistory').lean();
    if (!updatedAdmin) throw new Error('The broadcast was sent, but its admin history could not be saved.');
    const recentBroadcasts = (updatedAdmin.adminBroadcastHistory || [])
      .sort((first, second) =>
        new Date(second.sentAt).getTime() - new Date(first.sentAt).getTime() ||
        String(second._id).localeCompare(String(first._id))
      )
      .slice(0, ADMIN_BROADCAST_HISTORY_LIMIT)
      .map((broadcast) => ({
        id: String(broadcast._id),
        audience: broadcast.audience,
        message: broadcast.message,
        sentAt: broadcast.sentAt,
        recipientCount: broadcast.recipientCount,
        customerCount: broadcast.customerCount,
        salonOwnerCount: broadcast.salonOwnerCount,
      }));
    return res.status(201).json({
      success: true,
      recipientCount: recipients.length,
      recentBroadcasts,
      message: recipients.length
        ? `Notification sent to ${recipients.length} account${recipients.length === 1 ? '' : 's'}.`
        : 'No accounts matched the selected audience.',
    });
  } catch (error) {
    return next(error);
  }
};

const getRecentAdminBroadcasts = async (req, res, next) => {
  try {
    const admin = await User.findById(req.user._id).select('+adminBroadcastHistory').lean();
    if (!admin) return res.status(404).json({ success: false, message: 'Administrator account not found.' });
    const broadcasts = (admin.adminBroadcastHistory || [])
      .sort((first, second) =>
        new Date(second.sentAt).getTime() - new Date(first.sentAt).getTime() ||
        String(second._id).localeCompare(String(first._id))
      )
      .slice(0, ADMIN_BROADCAST_HISTORY_LIMIT)
      .map((broadcast) => ({
        id: String(broadcast._id),
        audience: broadcast.audience,
        message: broadcast.message,
        sentAt: broadcast.sentAt,
        recipientCount: broadcast.recipientCount,
        customerCount: broadcast.customerCount,
        salonOwnerCount: broadcast.salonOwnerCount,
      }));
    return res.json({ success: true, broadcasts });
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
    await ensurePendingUpiNotifications(req.user);
    await pruneNotificationHistoryForRole(req.user);
    const unreadCount = await Notification.countDocuments({ userId: req.user._id, readAt: null });
    return res.json({ success: true, unreadCount });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  getNotifications,
  setNotificationStar,
  getNotificationPosition,
  markNotificationRead,
  markAllNotificationsRead,
  getUnreadNotificationCount,
  sendAdminBroadcastNotification,
  getRecentAdminBroadcasts,
};
