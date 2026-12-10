const mongoose = require('mongoose');
const { sendPushToUsers } = require('../utils/webPush');

const notifyDevices = (notifications) => {
  setImmediate(() => {
    sendPushToUsers(notifications).catch((error) => {
      console.error('Could not send device notification:', error.message);
    });
  });
};

const notificationServiceSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    price: { type: Number, min: 0 },
    durationMinutes: { type: Number, min: 0 },
  },
  { _id: false }
);

const notificationDetailsSchema = new mongoose.Schema(
  {
    salonName: { type: String, maxlength: 100 },
    salonAddress: { type: String, maxlength: 200 },
    salonCity: { type: String, maxlength: 80 },
    salonEmail: { type: String, maxlength: 254 },
    salonPhone: { type: String, maxlength: 20 },
    customerName: { type: String, maxlength: 120 },
    customerUid: { type: String, maxlength: 32 },
    upiReference: { type: String, maxlength: 12 },
    paymentAmount: { type: Number, min: 0 },
    mapUrl: { type: String, maxlength: 500 },
    services: { type: [notificationServiceSchema], default: undefined },
    total: { type: Number, min: 0 },
    queuePosition: { type: Number, min: 1 },
    peopleAhead: { type: Number, min: 0 },
    estimatedWaitMinutes: { type: Number, min: 0 },
  },
  { _id: false }
);

const notificationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    type: {
      type: String,
      enum: [
        'turn_approaching',
        'booking_confirmed',
        'booking_created',
        'upi_reference_required',
        'upi_reference_submitted',
        'booking_cancelled',
        'booking_rejected',
        'booking_completed',
        'salon_customer_blocked',
        'salon_pending_approval',
        'salon_approved',
        'account_blocked',
        'admin_broadcast',
        'admin_announcement',
      ],
      required: true,
    },
    announcementId: { type: mongoose.Schema.Types.ObjectId, ref: 'Announcement' },
    title: { type: String, required: true, maxlength: 120 },
    message: { type: String, required: true, maxlength: 2000 },
    details: { type: notificationDetailsSchema, default: undefined },
    starredAt: { type: Date },
    readAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false, autoIndex: false }
);

notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index(
  { userId: 1, starredAt: -1, _id: -1 },
  { partialFilterExpression: { starredAt: { $exists: true } } }
);
notificationSchema.index(
  { userId: 1, bookingId: 1, type: 1 },
  { unique: true, partialFilterExpression: { bookingId: { $exists: true } } }
);
notificationSchema.index(
  { userId: 1, announcementId: 1 },
  { unique: true, partialFilterExpression: { announcementId: { $exists: true } } }
);
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

notificationSchema.set('toJSON', {
  transform(_doc, value) {
    value.id = value._id.toString();
    delete value._id;
    return value;
  },
});

notificationSchema.post('save', function sendDeviceNotification(notification) {
  notifyDevices([notification]);
});

notificationSchema.post('insertMany', function sendDeviceNotifications(notifications) {
  notifyDevices(notifications);
});

notificationSchema.post('updateOne', function sendUpdatedDeviceNotification(result) {
  const update = this.getUpdate() || {};
  const inserted = result?.upsertedCount > 0;
  const insertedFields = update.$setOnInsert || {};
  const changedFields = update.$set || {};
  const notification = inserted
    ? { ...insertedFields, ...changedFields }
    : changedFields.type && changedFields.title && changedFields.message
      ? changedFields
      : null;
  if (!notification) return;
  const userId = notification.userId || this.getFilter()?.userId;
  notifyDevices([{
    ...notification,
    id: notification.id || result?.upsertedId,
    bookingId: notification.bookingId || this.getFilter()?.bookingId,
    userId,
  }]);
});

module.exports = mongoose.models?.Notification || mongoose.model('Notification', notificationSchema);
