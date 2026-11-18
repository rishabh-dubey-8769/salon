const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/user');
const Otp = require('../models/otp');
const { generateAccountUid } = require('../utils/accountUid');
const { me, registerUser } = require('../controllers/authController');

const createResponse = () => ({
  statusCode: 200,
  cookie() {},
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const invoke = async (body) => {
  const response = createResponse();
  let forwardedError;
  await registerUser({ body }, response, (error) => { forwardedError = error; });
  assert.equal(forwardedError, undefined);
  return response;
};

test('authenticated account responses expose only the signed-in account UID', () => {
  for (const [role, uid] of [
    ['user', 'C123456789012345678901234'],
    ['owner', 'S123456789012345678901234'],
    ['admin', 'A123456789012345678901234'],
  ]) {
    const user = new User({ name: 'Test User', role, uid });
    const response = createResponse();

    me({ user }, response);

    assert.equal(response.body.user.uid, uid);
    assert.equal(Object.hasOwn(response.body.user, 'passwordHash'), false);
  }
});

test('registration requires a valid mobile contact number for customers and salon owners', async () => {
  for (const accountType of ['user', 'owner']) {
    for (const contactPhone of [undefined, 'not a phone']) {
      const response = await invoke({
        name: 'Test User',
        email: 'test@example.test',
        password: 'password',
        accountType,
        contactPhone,
      });
      assert.equal(response.statusCode, 400);
      assert.match(response.body.message, /valid mobile number/i);
    }
  }
});

test('registration stores a normalized mobile number without verifying it by OTP', async () => {
  const originals = {
    jwtSecret: process.env.JWT_SECRET,
    userExists: User.exists,
    userCreate: User.create,
    otpFindOneAndDelete: Otp.findOneAndDelete,
  };
  const createdAccounts = [];
  const verifiedContacts = [];
  process.env.JWT_SECRET = 'registration-test-secret';
  User.exists = async () => false;
  User.create = async (account) => {
    createdAccounts.push(account);
    return { id: `test-${account.role}`, ...account, uid: generateAccountUid(account.role) };
  };
  Otp.findOneAndDelete = async (filter) => {
    verifiedContacts.push(filter.contact);
    return { id: 'verified-email-otp' };
  };

  try {
    for (const accountType of ['user', 'owner']) {
      const response = await invoke({
        name: 'Test User',
        email: 'Test@Example.test',
        contactPhone: '+1 (415) 555-0123',
        password: 'password',
        accountType,
        verificationToken: 'a'.repeat(64),
      });
      assert.equal(response.statusCode, 201);
      assert.equal(response.body.user.role, accountType);
      assert.match(response.body.user.uid, accountType === 'owner' ? /^S\d{24}$/ : /^C\d{24}$/);
      assert.equal(Object.hasOwn(response.body.user, 'passwordHash'), false);
    }

    assert.deepEqual(createdAccounts.map(({ role }) => role), ['user', 'owner']);
    assert.deepEqual(createdAccounts.map(({ contactPhone }) => contactPhone), [
      '+14155550123',
      '+14155550123',
    ]);
    assert.deepEqual(verifiedContacts, ['test@example.test', 'test@example.test']);
  } finally {
    if (originals.jwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originals.jwtSecret;
    User.exists = originals.userExists;
    User.create = originals.userCreate;
    Otp.findOneAndDelete = originals.otpFindOneAndDelete;
  }
});
