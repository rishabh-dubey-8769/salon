const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/user');
const { restrictBlockedAccounts } = require('../middleware/authMiddleware');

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

const invokeRestrictedMiddleware = async ({ method, path, isActive = false, isDeleted = false }) => {
  const originalFindById = User.findById;
  const originalSecret = process.env.JWT_SECRET;
  const userId = new mongoose.Types.ObjectId();
  process.env.JWT_SECRET = 'restricted-account-middleware-test-secret';
  User.findById = async () => ({ _id: userId, role: 'user', isActive, isDeleted });
  const req = {
    method,
    path,
    headers: {},
    cookies: { token: jwt.sign({ sub: userId.toString() }, process.env.JWT_SECRET) },
  };
  const res = createResponse();
  let nextCalled = false;

  try {
    await restrictBlockedAccounts(req, res, () => {
      nextCalled = true;
    });
    return { req, res, nextCalled };
  } finally {
    User.findById = originalFindById;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  }
};

test('restricted accounts may reach notifications, authentication, and admin-chat endpoints', async () => {
  const blockedRequest = await invokeRestrictedMiddleware({ method: 'GET', path: '/api/bookings/my-bookings' });
  assert.equal(blockedRequest.nextCalled, false);
  assert.equal(blockedRequest.res.statusCode, 403);
  assert.equal(blockedRequest.res.body.code, 'ACCOUNT_RESTRICTED');

  const allowedChat = await invokeRestrictedMiddleware({ method: 'POST', path: '/api/messages/admin' });
  assert.equal(allowedChat.nextCalled, true);
  assert.equal(allowedChat.req.user.isActive, false);

  const allowedSessionCheck = await invokeRestrictedMiddleware({ method: 'GET', path: '/api/auth/me' });
  assert.equal(allowedSessionCheck.nextCalled, true);
  assert.equal(allowedSessionCheck.req.user.isActive, false);

  const allowedNotifications = await invokeRestrictedMiddleware({ method: 'GET', path: '/api/notifications' });
  assert.equal(allowedNotifications.nextCalled, true);
  const allowedMarkRead = await invokeRestrictedMiddleware({
    method: 'PATCH',
    path: '/api/notifications/0123456789abcdef01234567/read',
  });
  assert.equal(allowedMarkRead.nextCalled, true);
  const blockedBroadcast = await invokeRestrictedMiddleware({
    method: 'POST',
    path: '/api/admin/notifications/broadcast',
  });
  assert.equal(blockedBroadcast.nextCalled, false);
  assert.equal(blockedBroadcast.res.statusCode, 403);
});

test('active authenticated accounts are attached for downstream auth middleware', async () => {
  const result = await invokeRestrictedMiddleware({
    method: 'GET',
    path: '/api/bookings/my-bookings',
    isActive: true,
  });
  assert.equal(result.nextCalled, true);
  assert.equal(result.req.user.isActive, true);
});

test('deleted accounts cannot use restricted-account exceptions', async () => {
  const result = await invokeRestrictedMiddleware({
    method: 'GET',
    path: '/api/auth/me',
    isDeleted: true,
  });
  assert.equal(result.nextCalled, false);
  assert.equal(result.res.statusCode, 401);
  assert.equal(result.res.body.code, 'ACCOUNT_DELETED');
});
