const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Booking = require('../models/booking');
const Notification = require('../models/notification');
const PushSubscription = require('../models/pushSubscription');
const Rating = require('../models/rating');
const Salon = require('../models/salon');
const User = require('../models/user');
const {
  deleteCustomer,
  deleteManagedBooking,
  deleteManagedOwner,
  deleteManagedSalon,
} = require('../controllers/adminController');
const { getUserBookings } = require('../controllers/bookingController');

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

test('deleting a customer scrubs credentials and retains booking history as a tombstone', async () => {
  const originals = {
    userFindById: User.findById,
    userUpdateOne: User.updateOne,
    bookingUpdateMany: Booking.updateMany,
    pushDeleteMany: PushSubscription.deleteMany,
    notificationDeleteMany: Notification.deleteMany,
    ratingDeleteMany: Rating.deleteMany,
  };
  const customerId = new mongoose.Types.ObjectId();
  const customer = {
    _id: customerId,
    name: 'Customer Example',
    email: 'customer@example.com',
    uid: 'C123',
    role: 'user',
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
  };
  let accountUpdate;
  let bookingUpdate;
  const notificationDeletes = [];
  let ratingDeletes;
  User.findById = async () => customer;
  User.updateOne = async (filter, update) => {
    accountUpdate = { filter, update };
    return { modifiedCount: 1 };
  };
  Booking.updateMany = async (...args) => { bookingUpdate = args; return { modifiedCount: 2 }; };
  PushSubscription.deleteMany = async () => ({ deletedCount: 1 });
  Notification.deleteMany = async (filter) => { notificationDeletes.push(filter); return { deletedCount: 2 }; };
  Rating.deleteMany = async (filter) => { ratingDeletes = filter; return { deletedCount: 1 }; };

  try {
    const response = createResponse();
    await deleteCustomer({
      params: { id: customerId.toString() },
      user: { id: new mongoose.Types.ObjectId().toString() },
      body: { deleteEverything: true },
    }, response, assert.fail);

    assert.equal(response.statusCode, 200);
    assert.equal(accountUpdate.update.$set.isDeleted, true);
    assert.equal(accountUpdate.update.$set.isActive, false);
    assert.equal(accountUpdate.update.$set.deletedAccountSnapshot.name, customer.name);
    assert.ok(Object.hasOwn(accountUpdate.update.$unset, 'passwordHash'));
    assert.ok(Object.hasOwn(accountUpdate.update.$unset, 'email'));
    assert.deepEqual(bookingUpdate[0], { userId: customerId });
    assert.equal(bookingUpdate[1].$set.customerSnapshot.name, customer.name);
    assert.equal(bookingUpdate[1].$set.customerSnapshot.isDeleted, true);
    assert.deepEqual(notificationDeletes, [{ userId: customerId }]);
    assert.deepEqual(ratingDeletes, { userId: customerId });
    assert.match(response.body.message, /booking and chat history is retained/i);
  } finally {
    User.findById = originals.userFindById;
    User.updateOne = originals.userUpdateOne;
    Booking.updateMany = originals.bookingUpdateMany;
    PushSubscription.deleteMany = originals.pushDeleteMany;
    Notification.deleteMany = originals.notificationDeleteMany;
    Rating.deleteMany = originals.ratingDeleteMany;
  }
});

test('deleting a sole salon is refused and owner deletion tombstones all salons while preserving bookings', async () => {
  const originals = {
    userFindOne: User.findOne,
    userUpdateOne: User.updateOne,
    salonFind: Salon.find,
    salonUpdateMany: Salon.updateMany,
    bookingUpdateMany: Booking.updateMany,
    pushDeleteMany: PushSubscription.deleteMany,
    ratingDeleteMany: Rating.deleteMany,
    notificationDeleteMany: Notification.deleteMany,
  };
  const ownerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const salons = [
    { _id: new mongoose.Types.ObjectId(), name: 'Studio One' },
    { _id: new mongoose.Types.ObjectId(), name: 'Studio Two' },
  ];
  const owner = {
    _id: ownerId,
    name: 'Salon Owner',
    email: 'owner@example.com',
    uid: 'S123',
    role: 'owner',
    createdAt: new Date('2025-02-01T00:00:00.000Z'),
  };
  const bookingUpdates = [];
  let salonUpdate;
  let ownerUpdate;
  User.findOne = async () => owner;
  User.updateOne = async (_filter, update) => { ownerUpdate = update; return { modifiedCount: 1 }; };
  Salon.find = () => ({ select() { return this; }, lean: async () => salons });
  Salon.updateMany = async (filter, update) => {
    salonUpdate = { filter, update };
    return { modifiedCount: salons.length };
  };
  Booking.updateMany = async (filter, update) => {
    bookingUpdates.push({ filter, update });
    return { modifiedCount: 1 };
  };
  PushSubscription.deleteMany = async () => ({ deletedCount: 1 });
  Rating.deleteMany = async () => ({ deletedCount: 0 });
  Notification.deleteMany = async () => ({ deletedCount: 1 });

  try {
    const ownerDelete = await deleteManagedOwner({
      params: { id: ownerId.toString() },
      user: { id: adminId.toString() },
      body: { deleteEverything: false },
    }, createResponse(), assert.fail);
    assert.equal(ownerDelete.body.success, true);
    assert.equal(ownerUpdate.$set.isDeleted, true);
    assert.equal(ownerUpdate.$set.deletedAccountSnapshot.name, owner.name);
    assert.ok(Object.hasOwn(ownerUpdate.$unset, 'passwordHash'));
    assert.deepEqual(salonUpdate.filter, { ownerId, isDeleted: { $ne: true } });
    assert.equal(salonUpdate.update.$set.isDeleted, true);
    assert.equal(salonUpdate.update.$set.services.length, 0);
    assert.equal(bookingUpdates.length, salons.length);
    assert.ok(bookingUpdates.every(({ update }) => update.$set['salonSnapshot.isDeleted']));
    assert.ok(bookingUpdates.every(({ update }) => update.$set['salonSnapshot.ownerDeleted']));

    let activeSalonCount = 1;
    const findByIdOriginal = Salon.findById;
    const countOriginal = Salon.countDocuments;
    const updateOriginal = Salon.updateOne;
    const findOwnerOriginal = User.findById;
    const ratingDeleteOriginal = Rating.deleteMany;
    Salon.findById = async () => ({ _id: salons[0]._id, ownerId, name: salons[0].name });
    Salon.countDocuments = async () => activeSalonCount;
    let individualSalonUpdate;
    Salon.updateOne = async (filter, update) => {
      individualSalonUpdate = { filter, update };
      return { modifiedCount: 1 };
    };
    User.findById = () => ({ select: async () => owner });
    Rating.deleteMany = async () => ({ deletedCount: 0 });
    try {
      const refused = createResponse();
      await deleteManagedSalon({
        params: { id: salons[0]._id.toString() },
        user: { id: adminId.toString() },
        body: {},
      }, refused, assert.fail);
      assert.equal(refused.statusCode, 409);

      activeSalonCount = 2;
      const deletedSalon = createResponse();
      await deleteManagedSalon({
        params: { id: salons[0]._id.toString() },
        user: { id: adminId.toString() },
        body: {},
      }, deletedSalon, assert.fail);
      assert.equal(deletedSalon.body.success, true);
      assert.equal(individualSalonUpdate.update.$set.isDeleted, true);
      assert.equal(individualSalonUpdate.update.$set.name, undefined);
      assert.equal(bookingUpdates[2].update.$set['salonSnapshot.ownerDeleted'], false);
    } finally {
      Salon.findById = findByIdOriginal;
      Salon.countDocuments = countOriginal;
      Salon.updateOne = updateOriginal;
      User.findById = findOwnerOriginal;
      Rating.deleteMany = ratingDeleteOriginal;
    }
  } finally {
    User.findOne = originals.userFindOne;
    User.updateOne = originals.userUpdateOne;
    Salon.find = originals.salonFind;
    Salon.updateMany = originals.salonUpdateMany;
    Booking.updateMany = originals.bookingUpdateMany;
    PushSubscription.deleteMany = originals.pushDeleteMany;
    Rating.deleteMany = originals.ratingDeleteMany;
    Notification.deleteMany = originals.notificationDeleteMany;
  }
});

test('booking deletion hides one party or permanently deletes for both', async () => {
  const originals = {
    bookingFindById: Booking.findById,
    bookingUpdateOne: Booking.updateOne,
    bookingDeleteOne: Booking.deleteOne,
    notificationDeleteMany: Notification.deleteMany,
    salonFindById: Salon.findById,
  };
  const bookingId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();
  const salonId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const booking = {
    _id: bookingId,
    userId: customerId,
    salonId,
    deletedForCustomers: false,
    deletedForSalonOwners: false,
  };
  const updates = [];
  const deletions = [];
  Booking.findById = () => ({ select: async () => booking });
  Booking.updateOne = async (...args) => { updates.push(args); return { modifiedCount: 1 }; };
  Booking.deleteOne = async (filter) => { deletions.push(filter); return { deletedCount: 1 }; };
  Notification.deleteMany = async (filter) => { deletions.push(filter); return { deletedCount: 1 }; };
  Salon.findById = () => ({ select: async () => ({ ownerId }) });

  try {
    const ownerHistoryResponse = createResponse();
    await deleteManagedBooking({
      params: { id: bookingId.toString() },
      body: { customer: false, salonOwner: true },
    }, ownerHistoryResponse, assert.fail);
    assert.equal(updates[0][1].$set.deletedForSalonOwners, true);
    assert.equal(updates[0][1].$set.deletedForCustomers, undefined);
    assert.deepEqual(deletions[0], { bookingId, userId: ownerId });
    assert.equal(ownerHistoryResponse.body.permanentlyDeleted, false);

    const bothHistoryResponse = createResponse();
    await deleteManagedBooking({
      params: { id: bookingId.toString() },
      body: { customer: true, salonOwner: true },
    }, bothHistoryResponse, assert.fail);
    assert.deepEqual(deletions[1], { _id: bookingId });
    assert.deepEqual(deletions[2], { bookingId });
    assert.equal(bothHistoryResponse.body.permanentlyDeleted, true);
  } finally {
    Booking.findById = originals.bookingFindById;
    Booking.updateOne = originals.bookingUpdateOne;
    Booking.deleteOne = originals.bookingDeleteOne;
    Notification.deleteMany = originals.notificationDeleteMany;
    Salon.findById = originals.salonFindById;
  }
});

test('customer booking lists exclude bookings removed from customer history', async () => {
  const originalFind = Booking.find;
  const originalCountDocuments = Booking.countDocuments;
  let listFilter;
  let countFilter;
  Booking.find = (filter) => {
    listFilter = filter;
    return {
      populate() { return this; },
      sort() { return this; },
      limit() { return this; },
      skip() { return this; },
      then(resolve, reject) { return Promise.resolve([]).then(resolve, reject); },
    };
  };
  Booking.countDocuments = async (filter) => {
    countFilter = filter;
    return 0;
  };

  try {
    const response = createResponse();
    await getUserBookings({ query: {}, user: { id: 'customer-id', role: 'user' } }, response, assert.fail);
    assert.deepEqual(listFilter, { userId: 'customer-id', deletedForCustomers: { $ne: true } });
    assert.deepEqual(countFilter, listFilter);
    assert.deepEqual(response.body.bookings, []);
  } finally {
    Booking.find = originalFind;
    Booking.countDocuments = originalCountDocuments;
  }
});
