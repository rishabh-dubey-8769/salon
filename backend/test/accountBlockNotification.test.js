const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/user');
const Salon = require('../models/salon');
const Notification = require('../models/notification');
const { updateCustomer } = require('../controllers/adminController');
const { setCustomerBlock } = require('../controllers/salonController');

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

test('global and newly applied salon blocks notify the affected customer', async () => {
  const originals = {
    userFindById: User.findById,
    userFindOne: User.findOne,
    salonFindOne: Salon.findOne,
    salonUpdateOne: Salon.updateOne,
    notificationCreate: Notification.create,
    notificationFind: Notification.find,
  };
  const userId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const salonId = new mongoose.Types.ObjectId();
  const customer = {
    _id: userId,
    role: 'user',
    isActive: true,
    async save() {},
    toObject() {
      return { id: this._id.toString(), isActive: this.isActive };
    },
  };
  const createdNotifications = [];
  User.findById = async () => customer;
  Notification.create = async (notification) => {
    createdNotifications.push(notification);
    return notification;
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
    await updateCustomer({
      params: { id: userId.toString() },
      user: { id: adminId.toString() },
      body: { isActive: false },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(createdNotifications.length, 1);
    assert.equal(createdNotifications[0].userId, userId);
    assert.equal(createdNotifications[0].type, 'account_blocked');
    assert.match(createdNotifications[0].message, /blocked by an administrator/i);
    assert.equal(Object.hasOwn(createdNotifications[0], 'bookingId'), false);

    await updateCustomer({
      params: { id: userId.toString() },
      user: { id: adminId.toString() },
      body: { isActive: false },
    }, createResponse(), (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(createdNotifications.length, 1);

    User.findOne = () => ({ select: async () => ({ _id: userId }) });
    Salon.findOne = async () => ({ _id: salonId, name: 'Test Salon' });
    let salonBlockUpdates = 0;
    Salon.updateOne = async () => ({
      acknowledged: true,
      modifiedCount: salonBlockUpdates++ === 0 ? 1 : 0,
    });
    const salonBlockResponse = createResponse();
    await setCustomerBlock({
      params: { id: salonId.toString(), customerId: userId.toString() },
      user: { id: adminId.toString() },
      body: { blocked: true },
    }, salonBlockResponse, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(salonBlockResponse.statusCode, 200);
    assert.equal(createdNotifications.length, 2);
    assert.equal(createdNotifications[1].userId, userId);
    assert.equal(createdNotifications[1].type, 'salon_customer_blocked');
    assert.match(createdNotifications[1].message, /Test Salon/);

    await setCustomerBlock({
      params: { id: salonId.toString(), customerId: userId.toString() },
      user: { id: adminId.toString() },
      body: { blocked: true },
    }, createResponse(), (error) => { forwardedError = error; });
    assert.equal(forwardedError, undefined);
    assert.equal(createdNotifications.length, 2);
  } finally {
    User.findById = originals.userFindById;
    User.findOne = originals.userFindOne;
    Salon.findOne = originals.salonFindOne;
    Salon.updateOne = originals.salonUpdateOne;
    Notification.create = originals.notificationCreate;
    Notification.find = originals.notificationFind;
  }
});

test('a notification failure does not turn a successfully saved account block into an API failure', async () => {
  const originals = {
    userFindById: User.findById,
    notificationCreate: Notification.create,
    consoleError: console.error,
  };
  const userId = new mongoose.Types.ObjectId();
  const customer = {
    _id: userId,
    role: 'user',
    isActive: true,
    async save() {},
    toObject() {
      return { id: this._id.toString(), isActive: this.isActive };
    },
  };
  const errors = [];
  User.findById = async () => customer;
  Notification.create = async () => { throw new Error('notification storage unavailable'); };
  console.error = (...args) => errors.push(args);

  try {
    const response = createResponse();
    let forwardedError;
    await updateCustomer({
      params: { id: userId.toString() },
      user: { id: new mongoose.Types.ObjectId().toString() },
      body: { isActive: false },
    }, response, (error) => { forwardedError = error; });

    assert.equal(forwardedError, undefined);
    assert.equal(response.statusCode, 200);
    assert.equal(customer.isActive, false);
    assert.equal(response.body.customer.isActive, false);
    assert.match(response.body.message, /notification could not be completed/i);
    assert.equal(errors.length, 1);
  } finally {
    User.findById = originals.userFindById;
    Notification.create = originals.notificationCreate;
    console.error = originals.consoleError;
  }
});
