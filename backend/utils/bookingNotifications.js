const Notification = require('../models/notification');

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
    return Boolean(result.upsertedCount);
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
};

module.exports = { createBookingNotification };
