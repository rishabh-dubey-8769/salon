const Salon = require('../models/salon');
const { createBookingNotification } = require('./bookingNotifications');
const { queueForSalon } = require('./queue');

const TURN_ALERT_THRESHOLD_MINUTES = 15;

const sendQueueTurnNotifications = async () => {
  const salons = await Salon.find({ isApproved: true, isActive: true })
    .select('_id name address city lat lng ownerId')
    .populate('ownerId', 'email contactPhone phone')
    .lean();
  let createdCount = 0;

  for (const salon of salons) {
    const queue = await queueForSalon(salon._id);
    for (const booking of queue) {
      const remainingMinutes = booking.estimatedWaitMinutes;
      if (
        booking.status !== 'waiting' ||
        !Number.isFinite(remainingMinutes) ||
        remainingMinutes > TURN_ALERT_THRESHOLD_MINUTES ||
        !booking.user?._id
      ) {
        continue;
      }

      const services = booking.services.map((service) => service.name).join(', ');
      const message = remainingMinutes > 0
        ? `Your turn at ${salon.name} for ${services} is coming up in about ${remainingMinutes} minute${remainingMinutes === 1 ? '' : 's'}.`
        : `Your turn at ${salon.name} for ${services} is coming up now.`;
      const created = await createBookingNotification({
        booking,
        salon,
        type: 'turn_approaching',
        title: 'Your salon turn is approaching',
        message,
        queuePosition: booking.queuePosition,
        peopleAhead: Math.max(0, booking.queuePosition - 1),
        estimatedWaitMinutes: remainingMinutes,
      });
      if (created) createdCount += 1;
    }
  }

  return createdCount;
};

module.exports = { sendQueueTurnNotifications, TURN_ALERT_THRESHOLD_MINUTES };
