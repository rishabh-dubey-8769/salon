const Notification = require('../models/notification');
const User = require('../models/user');
const {
  CUSTOMER_NOTIFICATION_LIMIT,
  ADMIN_NOTIFICATION_LIMIT,
  pruneNotificationHistory,
} = require('./notificationRetention');

const NOTIFICATION_RETENTION_DAYS = 30;

const createBookingNotification = async ({
  booking,
  salon,
  type,
  title,
  message,
  queuePosition,
  peopleAhead,
  estimatedWaitMinutes,
}) => {
  const userId = booking.user?._id || booking.userId;
  if (!userId) throw new Error('Cannot create a booking notification without a booking customer.');

  const coordinates = Number.isFinite(salon?.lat) && Number.isFinite(salon?.lng)
    ? `${salon.lat},${salon.lng}`
    : '';
  const mapUrl = coordinates
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(coordinates)}`
    : '';
  const owner = salon?.ownerId || {};
  const services = (booking.services || []).map((service) => ({
    name: service.name,
    price: service.price,
    durationMinutes: service.durationMinutes,
  }));
  const details = {
    salonName: salon?.name || booking.salonSnapshot?.name,
    salonAddress: salon?.address || booking.salonSnapshot?.address,
    salonCity: salon?.city || booking.salonSnapshot?.city,
    salonEmail: owner.email || undefined,
    salonPhone: owner.contactPhone || owner.phone || undefined,
    mapUrl: mapUrl || undefined,
    services,
    total: booking.total,
    queuePosition,
    peopleAhead,
    estimatedWaitMinutes,
  };
  const expiresAt = new Date(Date.now() + NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  try {
    const result = await Notification.updateOne(
      { userId, bookingId: booking._id || booking.id, type },
      {
        $setOnInsert: {
          userId,
          bookingId: booking._id || booking.id,
          type,
          title,
          message,
          details,
          expiresAt,
        },
      },
      { upsert: true, runValidators: true }
    );
    if (result.upsertedCount) await pruneNotificationHistory(userId, CUSTOMER_NOTIFICATION_LIMIT);
    return Boolean(result.upsertedCount);
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
};

const createAdminBookingNotification = async ({ booking, customer }) => {
  const admins = await User.find({ role: 'admin' }).select('_id').lean();
  const bookingId = booking._id || booking.id;
  const customerName = customer?.name || 'A customer';
  const salonName = booking.salonSnapshot?.name || 'a salon';
  const services = (booking.services || []).map((service) => ({
    name: service.name,
    price: service.price,
    durationMinutes: service.durationMinutes,
  }));
  const expiresAt = new Date(Date.now() + NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const results = await Promise.all(admins.map(async ({ _id: userId }) => {
    try {
      const result = await Notification.updateOne(
        { userId, bookingId, type: 'booking_created' },
        {
          $setOnInsert: {
            userId,
            bookingId,
            type: 'booking_created',
            title: 'New customer booking',
            message: 'Review the customer, salon, and service details below.',
            details: {
              customerName,
              salonName,
              services,
              total: booking.total,
            },
            expiresAt,
          },
        },
        { upsert: true, runValidators: true }
      );
      if (result.upsertedCount) await pruneNotificationHistory(userId, ADMIN_NOTIFICATION_LIMIT);
      return Boolean(result.upsertedCount);
    } catch (error) {
      if (error.code === 11000) return false;
      throw error;
    }
  }));

  return results.filter(Boolean).length;
};

const createCustomerUpiReferenceNotification = async ({ booking, customer }) => {
  const userId = customer._id || booking.userId;
  const bookingId = booking._id || booking.id;
  const services = (booking.services || []).map((service) => ({
    name: service.name,
    price: service.price,
    durationMinutes: service.durationMinutes,
  }));
  const salonName = booking.salonSnapshot?.name || 'your salon';
  const expiresAt = new Date(Date.now() + NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const result = await Notification.updateOne(
    { userId, bookingId, type: 'upi_reference_required' },
    {
      $setOnInsert: {
        userId,
        bookingId,
        type: 'upi_reference_required',
        title: 'Submit your UPI payment reference',
        message: 'Pay the advance, then submit your UPI reference below.',
        details: {
          salonName,
          services,
          total: booking.total,
          paymentAmount: booking.paymentAmount,
        },
        expiresAt,
      },
    },
    { upsert: true, runValidators: true }
  );
  if (result.upsertedCount) await pruneNotificationHistory(userId, CUSTOMER_NOTIFICATION_LIMIT);
  return Boolean(result.upsertedCount);
};

const updateCustomerUpiReferenceNotification = async ({ booking, customer, upiReference }) => {
  const userId = customer._id || booking.userId;
  const bookingId = booking._id || booking.id;
  const result = await Notification.updateOne(
    { userId, bookingId, type: 'upi_reference_required' },
    {
      $set: {
        type: 'upi_reference_submitted',
        title: 'UPI reference submitted',
        message: 'Reference submitted; awaiting administrator verification.',
        'details.upiReference': upiReference,
        readAt: new Date(),
      },
    }
  );
  return result.modifiedCount === 1;
};

const cancelCustomerUpiReferenceNotification = async ({ booking, userId }) => {
  const result = await Notification.updateOne(
    { userId, bookingId: booking._id || booking.id, type: 'upi_reference_required' },
    {
      $set: {
        type: 'booking_cancelled',
        title: 'Booking cancelled',
        message: `Your unpaid booking at ${booking.salonSnapshot?.name || 'the salon'} was cancelled.`,
        readAt: new Date(),
      },
    }
  );
  return result.modifiedCount === 1;
};

const createAdminUpiReferenceNotification = async ({ booking, customer, upiReference }) => {
  const admins = await User.find({ role: 'admin' }).select('_id').lean();
  const bookingId = booking._id || booking.id;
  const customerName = customer?.name || 'A customer';
  const customerUid = customer?.uid || 'Not assigned';
  const salonName = booking.salonSnapshot?.name || 'a salon';
  const services = (booking.services || []).map((service) => ({
    name: service.name,
    price: service.price,
    durationMinutes: service.durationMinutes,
  }));
  const expiresAt = new Date(Date.now() + NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const results = await Promise.all(admins.map(async ({ _id: userId }) => {
    try {
      const result = await Notification.updateOne(
        { userId, bookingId, type: 'upi_reference_submitted' },
        {
          $setOnInsert: {
            userId,
            bookingId,
            type: 'upi_reference_submitted',
            title: 'UPI payment reference submitted',
            message: 'Verify the payment credit before confirming this booking.',
            details: {
              customerName,
              customerUid,
              salonName,
              services,
              total: booking.total,
              paymentAmount: booking.paymentAmount,
              upiReference,
            },
            expiresAt,
          },
        },
        { upsert: true, runValidators: true }
      );
      if (result.upsertedCount) await pruneNotificationHistory(userId, ADMIN_NOTIFICATION_LIMIT);
      return Boolean(result.upsertedCount);
    } catch (error) {
      if (error.code === 11000) return false;
      throw error;
    }
  }));

  return results.filter(Boolean).length;
};

module.exports = {
  createBookingNotification,
  createAdminBookingNotification,
  createCustomerUpiReferenceNotification,
  updateCustomerUpiReferenceNotification,
  cancelCustomerUpiReferenceNotification,
  createAdminUpiReferenceNotification,
};
