const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Booking = require('../models/booking');
const Notification = require('../models/notification');
const Salon = require('../models/salon');
const User = require('../models/user');
const { createBooking } = require('../controllers/bookingController');
const { getManagedBookings } = require('../controllers/adminController');

const createResponse = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const runCreateBooking = async ({ notificationError } = {}) => {
  const originals = {
    bookingCreate: Booking.create,
    bookingDeleteOne: Booking.deleteOne,
    salonFindOne: Salon.findOne,
    salonFindByIdAndUpdate: Salon.findByIdAndUpdate,
    userFindOneAndUpdate: User.findOneAndUpdate,
    userFind: User.find,
    notificationUpdateOne: Notification.updateOne,
    notificationFind: Notification.find,
    adminUpiId: process.env.ADMIN_UPI_ID,
    adminUpiName: process.env.ADMIN_UPI_NAME,
  };
  const customerId = new mongoose.Types.ObjectId();
  const serviceId = new mongoose.Types.ObjectId();
  const adminIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  const bookingId = new mongoose.Types.ObjectId();
  const customer = { _id: customerId, id: customerId.toString(), name: 'Jamie Customer' };
  const booking = {
    _id: bookingId,
    id: bookingId.toString(),
    salonSnapshot: { name: 'Studio One' },
    services: [{ name: 'Trim', category: 'Hair', price: 35, durationMinutes: 30 }],
    total: 35,
    paymentAmount: 1,
  };
  const notificationUpdates = [];
  let deletedBooking = false;
  process.env.ADMIN_UPI_ID = 'studio@example.test';
  process.env.ADMIN_UPI_NAME = 'SalonFlow';
  Salon.findOne = () => ({ select: async () => ({
    _id: new mongoose.Types.ObjectId(),
    name: 'Studio One',
    city: 'Springfield',
    address: '1 Main Street',
    services: [{
      _id: serviceId,
      name: 'Trim',
      category: 'Hair',
      price: 35,
      durationMinutes: 30,
    }],
    blockedCustomerIds: [],
  }) });
  Salon.findByIdAndUpdate = async () => ({ queueCounter: 1 });
  User.findOneAndUpdate = async () => customer;
  User.find = () => ({
    select() { return this; },
    lean: async () => adminIds.map((_id) => ({ _id })),
  });
  Booking.create = async () => booking;
  Booking.deleteOne = async () => {
    deletedBooking = true;
    return { deletedCount: 1 };
  };
  Notification.updateOne = async (filter, update, options) => {
    notificationUpdates.push({ filter, update, options });
    if (notificationError) throw notificationError;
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
    const appointmentDate = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await createBooking({
      body: {
        salonId: new mongoose.Types.ObjectId().toString(),
        serviceIds: [serviceId.toString()],
        appointmentDate,
        appointmentTimeZone: 'UTC',
      },
      user: { id: customerId.toString(), _id: customerId },
    }, response, (error) => { forwardedError = error; });
    return { response, forwardedError, notificationUpdates, deletedBooking, bookingId, adminIds };
  } finally {
    Booking.create = originals.bookingCreate;
    Booking.deleteOne = originals.bookingDeleteOne;
    Salon.findOne = originals.salonFindOne;
    Salon.findByIdAndUpdate = originals.salonFindByIdAndUpdate;
    User.findOneAndUpdate = originals.userFindOneAndUpdate;
    User.find = originals.userFind;
    Notification.updateOne = originals.notificationUpdateOne;
    Notification.find = originals.notificationFind;
    if (originals.adminUpiId === undefined) delete process.env.ADMIN_UPI_ID;
    else process.env.ADMIN_UPI_ID = originals.adminUpiId;
    if (originals.adminUpiName === undefined) delete process.env.ADMIN_UPI_NAME;
    else process.env.ADMIN_UPI_NAME = originals.adminUpiName;
  }
};

test('creating a booking sends each admin an idempotent notification with customer, salon, and services', async () => {
  const result = await runCreateBooking();

  assert.equal(result.forwardedError, undefined);
  assert.equal(result.response.statusCode, 201);
  const adminNotifications = result.notificationUpdates.filter(({ filter }) => filter.type === 'booking_created');
  const customerNotification = result.notificationUpdates.find(({ filter }) => filter.type === 'upi_reference_required');
  assert.equal(adminNotifications.length, 2);
  assert.deepEqual(adminNotifications.map(({ filter }) => filter.userId), result.adminIds);
  assert.ok(adminNotifications.every(({ filter }) => filter.bookingId.toString() === result.bookingId.toString()));
  const details = adminNotifications[0].update.$setOnInsert.details;
  assert.equal(adminNotifications[0].update.$setOnInsert.title, 'New customer booking');
  assert.ok(adminNotifications[0].update.$setOnInsert.message.length <= 60);
  assert.doesNotMatch(adminNotifications[0].update.$setOnInsert.message, /Jamie Customer|Studio One|Trim/);
  assert.equal(details.customerName, 'Jamie Customer');
  assert.equal(details.salonName, 'Studio One');
  assert.deepEqual(details.services, [
    { name: 'Trim', price: 35, durationMinutes: 30 },
  ]);
  assert.ok(adminNotifications.every(({ options }) => options.upsert));
  assert.ok(customerNotification);
  assert.equal(customerNotification.update.$setOnInsert.details.paymentAmount, 1);
  assert.equal(result.deletedBooking, false);
});

test('notification persistence failure does not roll back a successfully created booking', async () => {
  const originalConsoleError = console.error;
  const loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args);
  try {
    const result = await runCreateBooking({ notificationError: new Error('Notification store unavailable') });
    assert.equal(result.forwardedError, undefined);
    assert.equal(result.response.statusCode, 201);
    assert.equal(result.deletedBooking, false);
    assert.equal(loggedErrors.length, 2);
    assert.match(loggedErrors[0][0], /admin notification/i);
  } finally {
    console.error = originalConsoleError;
  }
});

test('admin booking management can retrieve a specific booking by ID', async () => {
  const originals = { find: Booking.find, countDocuments: Booking.countDocuments };
  const bookingId = new mongoose.Types.ObjectId();
  let capturedQuery;
  Booking.find = (query) => {
    capturedQuery = query;
    return {
      populate() { return this; },
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      lean: async () => [{ _id: bookingId }],
    };
  };
  Booking.countDocuments = async (query) => {
    assert.deepEqual(query, capturedQuery);
    return 1;
  };

  try {
    const response = createResponse();
    let forwardedError;
    await getManagedBookings({ query: { bookingId: bookingId.toString() } }, response, (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(capturedQuery._id, bookingId.toString());
    assert.equal(response.body.bookings.length, 1);
    const invalidResponse = createResponse();
    await getManagedBookings({ query: { bookingId: 'not-an-id' } }, invalidResponse, (error) => { forwardedError = error; });
    assert.equal(invalidResponse.statusCode, 400);
    assert.match(invalidResponse.body.message, /booking filter/i);
  } finally {
    Booking.find = originals.find;
    Booking.countDocuments = originals.countDocuments;
  }
});
