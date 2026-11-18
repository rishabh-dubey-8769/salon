const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Booking = require('../models/booking');
const Notification = require('../models/notification');
const Salon = require('../models/salon');
const User = require('../models/user');
const { queueForSalon } = require('../utils/queue');
const {
  confirmManagedBookingPayment,
  cancelManagedBookingPayment,
} = require('../controllers/adminController');
const { submitUpiReference } = require('../controllers/bookingController');

const createResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test('admin can confirm a pending UPI booking without a submitted reference', async () => {
  const originals = {
    findOneAndUpdate: Booking.findOneAndUpdate,
    find: Booking.find,
    updateOne: Booking.updateOne,
    salonFindById: Salon.findById,
    notificationUpdateOne: Notification.updateOne,
    notificationFind: Notification.find,
  };
  const salonId = new mongoose.Types.ObjectId();
  const booking = {
    _id: new mongoose.Types.ObjectId(),
    salonId,
    userId: new mongoose.Types.ObjectId(),
    status: 'waiting',
    priority: 'standard',
    queueSequence: 1,
    appointmentDate: new Date().toISOString().slice(0, 10),
    appointmentTimeZone: 'UTC',
    services: [{ name: 'Trim', price: 35, durationMinutes: 30 }],
    total: 35,
  };
  let capturedFilter;
  let capturedUpdate;
  let capturedQueueFilter;
  let queueWaitUpdate;
  let notificationUpdate;
  Booking.findOneAndUpdate = async (filter, update) => {
    capturedFilter = filter;
    capturedUpdate = update;
    return booking;
  };
  Booking.find = (filter) => {
    capturedQueueFilter = filter;
    return {
      populate() { return this; },
      lean: async () => [booking],
    };
  };
  Booking.updateOne = async (filter, update) => {
    queueWaitUpdate = { filter, update };
    return { acknowledged: true };
  };
  Salon.findById = () => ({
    select() { return this; },
    populate() { return this; },
    lean: async () => ({
      _id: salonId,
      name: 'Studio One',
      address: '1 Main Street',
      city: 'Springfield',
      lat: 10,
      lng: 20,
      ownerId: { email: 'owner@example.test', contactPhone: '+15551234567' },
    }),
  });
  Notification.updateOne = async (filter, update, options) => {
    notificationUpdate = { filter, update, options };
    return { upsertedCount: 1 };
  };
  Notification.find = () => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => [],
  });

  try {
    const response = createResponse();
    let forwardedError;
    await confirmManagedBookingPayment({
      params: { id: booking._id.toString() },
      user: { _id: new mongoose.Types.ObjectId() },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(capturedFilter.paymentMethod, 'upi_manual');
    assert.equal(capturedFilter.paymentStatus, 'pending');
    assert.equal(capturedFilter.status, 'pending_payment');
    assert.equal(Object.hasOwn(capturedFilter, 'upiReference'), false);
    assert.equal(capturedUpdate.$set.paymentStatus, 'paid');
    assert.equal(capturedUpdate.$set.status, 'waiting');
    assert.deepEqual(capturedQueueFilter.status.$in, ['waiting', 'in_service']);
    assert.equal(queueWaitUpdate.filter._id, booking._id.toString());
    assert.equal(queueWaitUpdate.update.$set.estimatedWaitMinutes, 0);
    assert.equal(notificationUpdate.filter.userId.toString(), booking.userId.toString());
    assert.equal(notificationUpdate.filter.bookingId.toString(), booking._id.toString());
    assert.equal(notificationUpdate.filter.type, 'booking_confirmed');
    assert.equal(notificationUpdate.update.$setOnInsert.details.queuePosition, 1);
    assert.equal(notificationUpdate.update.$setOnInsert.details.estimatedWaitMinutes, 0);
    assert.deepEqual(notificationUpdate.update.$setOnInsert.details.services, [
      { name: 'Trim', price: 35, durationMinutes: 30 },
    ]);
    assert.equal(notificationUpdate.update.$setOnInsert.details.total, 35);
    assert.match(notificationUpdate.update.$setOnInsert.details.mapUrl, /10%2C20/);
    assert.equal(notificationUpdate.options.upsert, true);
  } finally {
    Booking.findOneAndUpdate = originals.findOneAndUpdate;
    Booking.find = originals.find;
    Booking.updateOne = originals.updateOne;
    Salon.findById = originals.salonFindById;
    Notification.updateOne = originals.notificationUpdateOne;
    Notification.find = originals.notificationFind;
  }
});

test('admin can cancel an unpaid UPI booking only when no reference was submitted', async () => {
  const originals = {
    bookingFindOneAndUpdate: Booking.findOneAndUpdate,
    userUpdateOne: User.updateOne,
    notificationUpdateOne: Notification.updateOne,
  };
  const booking = {
    _id: new mongoose.Types.ObjectId(),
    userId: new mongoose.Types.ObjectId(),
    salonId: new mongoose.Types.ObjectId(),
    status: 'cancelled',
    paymentStatus: 'failed',
  };
  let capturedFilter;
  let capturedUpdate;
  let customerUpdate;
  let notificationUpdate;
  Booking.findOneAndUpdate = async (filter, update) => {
    capturedFilter = filter;
    capturedUpdate = update;
    return booking;
  };
  User.updateOne = async (filter, update) => {
    customerUpdate = { filter, update };
    return { modifiedCount: 1 };
  };
  Notification.updateOne = async (filter, update) => {
    notificationUpdate = { filter, update };
    return { modifiedCount: 1 };
  };

  try {
    const response = createResponse();
    let forwardedError;
    await cancelManagedBookingPayment({
      params: { id: booking._id.toString() },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(capturedFilter.paymentMethod, 'upi_manual');
    assert.equal(capturedFilter.paymentStatus, 'pending');
    assert.equal(capturedFilter.status, 'pending_payment');
    assert.ok(capturedFilter.$or.some((condition) => condition.upiReference?.$exists === false));
    assert.ok(capturedFilter.$or.some((condition) => condition.upiReference === null));
    assert.equal(capturedUpdate.$set.paymentStatus, 'failed');
    assert.equal(capturedUpdate.$set.status, 'cancelled');
    assert.equal(capturedUpdate.$unset.paymentExpiresAt, 1);
    assert.equal(customerUpdate.filter._id, booking.userId);
    assert.equal(customerUpdate.update.$inc.activeBookingCount, -1);
    assert.equal(notificationUpdate.filter.type, 'upi_reference_required');
    assert.equal(notificationUpdate.update.$set.type, 'booking_cancelled');
  } finally {
    Booking.findOneAndUpdate = originals.bookingFindOneAndUpdate;
    User.updateOne = originals.userUpdateOne;
    Notification.updateOne = originals.notificationUpdateOne;
  }
});

test('confirmed same-day UPI bookings without references appear in the live owner queue', async () => {
  const originalFind = Booking.find;
  const today = new Date();
  const appointmentDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(today);
  const booking = {
    _id: new mongoose.Types.ObjectId(),
    salonId: new mongoose.Types.ObjectId(),
    userId: { _id: new mongoose.Types.ObjectId(), name: 'Customer' },
    status: 'waiting',
    paymentStatus: 'paid',
    paymentMethod: 'upi_manual',
    appointmentDate,
    appointmentTimeZone: 'UTC',
    priority: 'standard',
    queueSequence: 4,
    services: [{ durationMinutes: 30 }],
  };
  let capturedFilter;
  Booking.find = (filter) => {
    capturedFilter = filter;
    return {
      populate() { return this; },
      lean: async () => [booking],
    };
  };

  try {
    const queue = await queueForSalon(booking.salonId);
    assert.deepEqual(capturedFilter.status.$in, ['waiting', 'in_service']);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].id, booking._id.toString());
    assert.equal(queue[0].queuePosition, 1);
    assert.equal(Object.hasOwn(queue[0], 'upiReference'), false);
  } finally {
    Booking.find = originalFind;
  }
});

test('customer may add a UPI reference after an admin has confirmed payment', async () => {
  const originals = {
    findOneAndUpdate: Booking.findOneAndUpdate,
    notificationUpdateOne: Notification.updateOne,
    notificationFind: Notification.find,
    userFind: User.find,
  };
  const adminId = new mongoose.Types.ObjectId();
  let capturedFilter;
  const notificationUpdates = [];
  Booking.findOneAndUpdate = async (filter) => {
    capturedFilter = filter;
    return {
      _id: filter._id,
      userId: new mongoose.Types.ObjectId(),
      salonSnapshot: { name: 'Studio One' },
      services: [{ name: 'Trim', price: 35, durationMinutes: 30 }],
      total: 35,
      paymentAmount: 1,
      upiReference: '123456789012',
    };
  };
  User.find = () => ({
    select() { return this; },
    lean: async () => [{ _id: adminId }],
  });
  Notification.updateOne = async (filter, update, options) => {
    notificationUpdates.push({ filter, update, options });
    return { modifiedCount: 1, upsertedCount: 1 };
  };
  Notification.find = () => ({
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    lean: async () => [],
  });

  try {
    const response = createResponse();
    let forwardedError;
    await submitUpiReference({
      params: { id: '0123456789abcdef01234567' },
      user: { id: 'customer-id', name: 'Jamie Customer', uid: 'C012345678901234567890123' },
      body: { upiReference: '123456789012' },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.booking.upiReference, '123456789012');
    assert.equal(capturedFilter.paymentMethod, 'upi_manual');
    assert.equal(capturedFilter.upiReference.$exists, false);
    assert.ok(capturedFilter.$or.some((condition) =>
      condition.paymentStatus === 'pending' && condition.status === 'pending_payment'
    ));
    assert.ok(capturedFilter.$or.some((condition) =>
      condition.paymentStatus === 'paid' &&
      condition.status.$in.includes('waiting') &&
      condition.paymentVerifiedAt.$exists === true
    ));
    const adminNotification = notificationUpdates.find(({ filter }) => filter.type === 'upi_reference_submitted');
    assert.ok(adminNotification);
    assert.equal(adminNotification.update.$setOnInsert.details.customerName, 'Jamie Customer');
    assert.equal(adminNotification.update.$setOnInsert.details.customerUid, 'C012345678901234567890123');
    assert.equal(adminNotification.update.$setOnInsert.details.upiReference, '123456789012');
    assert.equal(adminNotification.filter.userId.toString(), adminId.toString());
  } finally {
    Booking.findOneAndUpdate = originals.findOneAndUpdate;
    Notification.updateOne = originals.notificationUpdateOne;
    Notification.find = originals.notificationFind;
    User.find = originals.userFind;
  }
});

test('UPI reference submission accepts 10 through 12 digits and rejects other lengths', async () => {
  const originalFindOneAndUpdate = Booking.findOneAndUpdate;
  let updateCount = 0;
  Booking.findOneAndUpdate = async () => {
    updateCount += 1;
    return null;
  };

  try {
    for (const reference of ['123456789', '1234567890123']) {
      const response = createResponse();
      await submitUpiReference({
        params: { id: '0123456789abcdef01234567' },
        user: { id: 'customer-id' },
        body: { upiReference: reference },
      }, response, () => {});
      assert.equal(response.statusCode, 400);
    }
    assert.equal(updateCount, 0);
  } finally {
    Booking.findOneAndUpdate = originalFindOneAndUpdate;
  }
});
