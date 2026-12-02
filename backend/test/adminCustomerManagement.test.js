const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/user');
const Salon = require('../models/salon');
const { getCustomers, getManagedSalons } = require('../controllers/adminController');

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

test('admin customer listing treats legacy accounts without isActive as active', async () => {
  const originals = { find: User.find, countDocuments: User.countDocuments };
  const customer = { _id: '0123456789abcdef01234567', role: 'user' };
  let query;
  User.find = (filter) => {
    query = filter;
    return {
      select() { return this; },
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      lean: async () => [customer],
    };
  };
  User.countDocuments = async () => 1;

  try {
    const response = createResponse();
    await getCustomers({ query: { active: 'true' } }, response, assert.fail);
    assert.deepEqual(query.isActive, { $ne: false });
    assert.equal(response.body.customers[0].isActive, true);

    await getCustomers({ query: { active: 'false' } }, createResponse(), assert.fail);
    assert.equal(query.isActive, false);
  } finally {
    User.find = originals.find;
    User.countDocuments = originals.countDocuments;
  }
});

test('admin salon listing includes owner contact mobile numbers', async () => {
  const originals = {
    userFind: User.find,
    salonFind: Salon.find,
    salonCountDocuments: Salon.countDocuments,
  };
  let ownerProjection = '';
  User.find = () => ({
    select() { return this; },
    lean: async () => [],
  });
  Salon.find = () => ({
    populate(path, projection) {
      assert.equal(path, 'ownerId');
      ownerProjection = projection;
      return this;
    },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    lean: async () => [],
  });
  Salon.countDocuments = async () => 0;

  try {
    await getManagedSalons({ query: {} }, createResponse(), assert.fail);
    assert.match(ownerProjection, /\bcontactPhone\b/);
    assert.match(ownerProjection, /\bphone\b/);
  } finally {
    User.find = originals.userFind;
    Salon.find = originals.salonFind;
    Salon.countDocuments = originals.salonCountDocuments;
  }
});
