const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Salon = require('../models/salon');
const User = require('../models/user');
const Notification = require('../models/notification');
const { createSalon, updateMySalon } = require('../controllers/salonController');
const { setSalonApproval, updateManagedSalon } = require('../controllers/adminController');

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

const validBody = (overrides = {}) => ({
  name: 'Updated Salon',
  ownerName: 'Owner Example',
  city: 'Sample City',
  address: '1 Main Street',
  phone: '+1 (415) 555-0123',
  lat: 10,
  lng: 20,
  pinCode: '12345',
  services: [{ name: 'Trim', category: 'Haircut', price: 20, durationMinutes: 30 }],
  image: '',
  images: [],
  ...overrides,
});

test('creating a salon syncs its contact number to the owner account and existing salons', async () => {
  const originals = {
    salonCreate: Salon.create,
    salonUpdateMany: Salon.updateMany,
    userFindByIdAndUpdate: User.findByIdAndUpdate,
    userFind: User.find,
    notificationInsertMany: Notification.insertMany,
  };
  const ownerId = new mongoose.Types.ObjectId();
  const adminIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  let createdSalon;
  let salonUpdate;
  let ownerUpdate;
  let adminNotifications;
  try {
    Salon.create = async (value) => {
      createdSalon = value;
      return { _id: new mongoose.Types.ObjectId(), ...value };
    };
    Salon.updateMany = async (filter, update) => {
      salonUpdate = { filter, update };
      return { acknowledged: true, modifiedCount: 1 };
    };
    User.findByIdAndUpdate = async (id, update) => {
      ownerUpdate = { id, update };
      return { name: 'Owner Example', contactPhone: '+14155550123' };
    };
    User.find = (filter) => {
      assert.deepEqual(filter, { role: 'admin', isActive: true });
      return {
        select() { return this; },
        lean: async () => adminIds.map((_id) => ({ _id })),
      };
    };
    Notification.insertMany = async (notifications) => {
      adminNotifications = notifications;
      return notifications;
    };

    const response = createResponse();
    await createSalon({
      user: { id: ownerId.toString() },
      body: validBody({ ownerName: undefined }),
    }, response, assert.fail);

    assert.equal(response.statusCode, 201);
    assert.equal(createdSalon.phone, '+14155550123');
    assert.deepEqual(ownerUpdate, {
      id: ownerId.toString(),
      update: { $set: { contactPhone: '+14155550123' } },
    });
    assert.deepEqual(salonUpdate, {
      filter: { ownerId: ownerId.toString(), isDeleted: { $ne: true } },
      update: { $set: { phone: '+14155550123' } },
    });
    assert.equal(adminNotifications.length, adminIds.length);
    assert.deepEqual(adminNotifications.map(({ userId }) => userId), adminIds);
    assert.equal(adminNotifications[0].type, 'salon_pending_approval');
    assert.equal(adminNotifications[0].details.salonName, 'Updated Salon');
  } finally {
    Salon.create = originals.salonCreate;
    Salon.updateMany = originals.salonUpdateMany;
    User.findByIdAndUpdate = originals.userFindByIdAndUpdate;
    User.find = originals.userFind;
    Notification.insertMany = originals.notificationInsertMany;
  }
});

test('salon approval notifies its owner once through either admin approval path', async () => {
  const originals = {
    salonFindOneAndUpdate: Salon.findOneAndUpdate,
    salonFindById: Salon.findById,
    notificationCreate: Notification.create,
  };
  const salonId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const serviceId = new mongoose.Types.ObjectId();
  for (const type of ['salon_pending_approval', 'salon_approved']) {
    const validationError = new Notification({
      userId: ownerId,
      type,
      title: 'Salon update',
      message: 'A salon update.',
      expiresAt: new Date(),
    }).validateSync();
    assert.equal(validationError, undefined);
  }
  const salon = {
    _id: salonId,
    ownerId,
    name: 'Studio One',
    city: 'Springfield',
    address: '1 Main Street',
    phone: '',
    lat: 10,
    lng: 20,
    pinCode: '',
    services: [{ _id: serviceId, name: 'Trim', category: 'Hair', price: 20, durationMinutes: 30 }],
    isApproved: false,
    isActive: true,
    isOpen: false,
    async save() {},
  };
  const notifications = [];
  Salon.findOneAndUpdate = async (filter, update) => {
    assert.deepEqual(filter, {
      _id: salonId.toString(),
      isApproved: { $ne: true },
      isDeleted: { $ne: true },
    });
    if (salon.isApproved) return null;
    salon.isApproved = update.$set.isApproved;
    return salon;
  };
  Salon.findById = async () => salon;
  Notification.create = async (notification) => {
    notifications.push(notification);
    return notification;
  };

  try {
    const approvalResponse = createResponse();
    await setSalonApproval({
      params: { id: salonId.toString() },
      body: { isApproved: true },
    }, approvalResponse, assert.fail);
    assert.equal(approvalResponse.body.salon.isApproved, true);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].userId, ownerId);
    assert.equal(notifications[0].type, 'salon_approved');

    await setSalonApproval({
      params: { id: salonId.toString() },
      body: { isApproved: true },
    }, createResponse(), assert.fail);
    assert.equal(notifications.length, 1);

    salon.isApproved = false;
    await updateManagedSalon({
      params: { id: salonId.toString() },
      body: { isApproved: true },
    }, createResponse(), assert.fail);
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].userId, ownerId);
    assert.equal(notifications[1].type, 'salon_approved');
  } finally {
    Salon.findOneAndUpdate = originals.salonFindOneAndUpdate;
    Salon.findById = originals.salonFindById;
    Notification.create = originals.notificationCreate;
  }
});

test('salon edits sync normalized owner contact details and phone across all owned salons', async () => {
  const originals = {
    salonFindOne: Salon.findOne,
    salonUpdateMany: Salon.updateMany,
    userFindByIdAndUpdate: User.findByIdAndUpdate,
  };
  const salonId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const salon = {
    _id: salonId,
    ownerId,
    services: [],
    save: async () => {},
  };
  let salonUpdate;
  let ownerUpdate;
  let ownerUpdateOptions;

  try {
    Salon.findOne = async (filter) => {
      assert.deepEqual(filter, {
        _id: salonId.toString(),
        ownerId: ownerId.toString(),
        isDeleted: { $ne: true },
      });
      return salon;
    };
    Salon.updateMany = async (filter, update) => {
      salonUpdate = { filter, update };
      return { acknowledged: true, modifiedCount: 2 };
    };
    User.findByIdAndUpdate = async (id, update, options) => {
      ownerUpdate = { id, update };
      ownerUpdateOptions = options;
      return { name: 'Owner Example', contactPhone: '+14155550123' };
    };

    const response = createResponse();
    await updateMySalon({
      params: { id: salonId.toString() },
      user: { id: ownerId.toString() },
      body: validBody(),
    }, response, assert.fail);

    assert.equal(response.statusCode, 200);
    assert.equal(salon.phone, '+14155550123');
    assert.deepEqual(salonUpdate, {
      filter: { ownerId: ownerId.toString(), isDeleted: { $ne: true } },
      update: { $set: { phone: '+14155550123' } },
    });
    assert.deepEqual(ownerUpdate, {
      id: ownerId.toString(),
      update: { $set: { contactPhone: '+14155550123', name: 'Owner Example' } },
    });
    assert.deepEqual(ownerUpdateOptions, { new: true, runValidators: true });
    assert.deepEqual(response.body.owner, { name: 'Owner Example', contactPhone: '+14155550123' });
  } finally {
    Salon.findOne = originals.salonFindOne;
    Salon.updateMany = originals.salonUpdateMany;
    User.findByIdAndUpdate = originals.userFindByIdAndUpdate;
  }
});

test('salon edits reject invalid owner details before writing account or salon data', async () => {
  const originalSalonFindOne = Salon.findOne;
  const originalSalonUpdateMany = Salon.updateMany;
  const originalUserUpdate = User.findByIdAndUpdate;
  let writes = 0;
  try {
    Salon.findOne = async () => { writes += 1; return null; };
    Salon.updateMany = async () => { writes += 1; };
    User.findByIdAndUpdate = async () => { writes += 1; };

    for (const body of [
      validBody({ phone: 'not a phone number' }),
      validBody({ ownerName: '   ' }),
    ]) {
      const response = createResponse();
      await updateMySalon({
        params: { id: new mongoose.Types.ObjectId().toString() },
        user: { id: new mongoose.Types.ObjectId().toString() },
        body,
      }, response, assert.fail);

      assert.equal(response.statusCode, 400);
    }
    assert.equal(writes, 0);
  } finally {
    Salon.findOne = originalSalonFindOne;
    Salon.updateMany = originalSalonUpdateMany;
    User.findByIdAndUpdate = originalUserUpdate;
  }
});
