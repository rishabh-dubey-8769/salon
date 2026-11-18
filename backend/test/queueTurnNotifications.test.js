const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Booking = require('../models/booking');
const Notification = require('../models/notification');
const Salon = require('../models/salon');
const { sendQueueTurnNotifications } = require('../utils/queueTurnNotifications');

test('queue turn notifications are sent once at fifteen minutes or less, not above the threshold', async () => {
  const originalSalonFind = Salon.find;
  const originalBookingFind = Booking.find;
  const originalNotificationUpdate = Notification.updateOne;
  const originalNotificationFind = Notification.find;
  const salonId = new mongoose.Types.ObjectId();
  const inServiceId = new mongoose.Types.ObjectId();
  const waitingBookingId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const salon = {
    _id: salonId,
    name: 'Studio One',
    address: '1 Main Street',
    city: 'Springfield',
    lat: 10,
    lng: 20,
    ownerId: { email: 'owner@example.test', contactPhone: '+15551234567' },
  };
  let serviceDuration = 15;
  let upsertedCount = 1;
  let duplicateRace = false;
  const notificationUpdates = [];
  const bookings = [
    {
      _id: inServiceId,
      status: 'in_service',
      queueSequence: 1,
      startedAt: new Date(Date.now() - 15_000),
      services: [{ name: 'Color', durationMinutes: serviceDuration }],
    },
    {
      _id: waitingBookingId,
      status: 'waiting',
      queueSequence: 2,
      userId: { _id: customerId },
      services: [{ name: 'Cut', price: 20, durationMinutes: 20 }],
      appointmentDate: new Date().toISOString().slice(0, 10),
      appointmentTimeZone: 'UTC',
    },
  ];

  Salon.find = () => ({
    select() { return this; },
    populate() { return this; },
    lean: async () => [salon],
  });
  Booking.find = () => ({
    populate: () => ({ lean: async () => bookings }),
  });
  Notification.updateOne = async (filter, update, options) => {
    notificationUpdates.push({ filter, update, options });
    if (duplicateRace) {
      const error = new Error('Duplicate notification upsert');
      error.code = 11000;
      throw error;
    }
    return { upsertedCount };
  };
  Notification.find = () => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => [],
  });

  try {
    assert.equal(await sendQueueTurnNotifications(), 1);
    assert.equal(notificationUpdates.length, 1);
    assert.equal(notificationUpdates[0].filter.userId.toString(), customerId.toString());
    assert.equal(notificationUpdates[0].filter.bookingId.toString(), waitingBookingId.toString());
    assert.match(notificationUpdates[0].update.$setOnInsert.message, /coming up in about 15 minutes/);
    assert.deepEqual(notificationUpdates[0].update.$setOnInsert.details.services, [
      { name: 'Cut', price: 20, durationMinutes: 20 },
    ]);
    assert.equal(notificationUpdates[0].update.$setOnInsert.details.queuePosition, 1);
    assert.equal(notificationUpdates[0].update.$setOnInsert.details.peopleAhead, 0);
    assert.equal(notificationUpdates[0].update.$setOnInsert.details.salonEmail, 'owner@example.test');
    assert.equal(notificationUpdates[0].update.$setOnInsert.details.salonPhone, '+15551234567');
    assert.match(notificationUpdates[0].update.$setOnInsert.details.mapUrl, /10%2C20/);
    assert.equal(notificationUpdates[0].options.upsert, true);

    upsertedCount = 0;
    assert.equal(await sendQueueTurnNotifications(), 0);

    duplicateRace = true;
    assert.equal(await sendQueueTurnNotifications(), 0);

    serviceDuration = 17;
    bookings[0].services[0].durationMinutes = serviceDuration;
    const updateCount = notificationUpdates.length;
    assert.equal(await sendQueueTurnNotifications(), 0);
    assert.equal(notificationUpdates.length, updateCount);
  } finally {
    Salon.find = originalSalonFind;
    Booking.find = originalBookingFind;
    Notification.updateOne = originalNotificationUpdate;
    Notification.find = originalNotificationFind;
  }
});
