const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Conversation = require('../models/conversation');
const Salon = require('../models/salon');
const User = require('../models/user');
const webPush = require('../utils/webPush');
const {
  getConversation,
  getInbox,
  getUnreadMessages,
  listRecipients,
  startConversation,
  sendConversationMessage,
  editConversationMessage,
  setConversationMessagePin,
  deleteConversationMessage,
} = require('../controllers/messageController');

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

test('conversation reads are restricted to its participants', async () => {
  const originalFindOne = Conversation.findOne;
  const userId = new mongoose.Types.ObjectId();
  Conversation.findOne = async () => null;
  const response = createResponse();

  try {
    await getConversation({
      params: { id: new mongoose.Types.ObjectId().toString() },
      user: { _id: userId },
    }, response, (error) => {
      throw error;
    });

    assert.equal(response.statusCode, 404);
    assert.equal(response.body.message, 'Conversation not found.');
  } finally {
    Conversation.findOne = originalFindOne;
  }
});

test('message pinning persists shared pin metadata and requires conversation membership', async () => {
  const originals = {
    findOne: Conversation.findOne,
    updateOne: Conversation.updateOne,
    userFindById: User.findById,
  };
  const participantId = new mongoose.Types.ObjectId();
  const counterpartId = new mongoose.Types.ObjectId();
  const outsiderId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const firstMessageId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const conversation = {
    participantIds: [participantId, counterpartId],
    messages: [{ _id: firstMessageId }, { _id: messageId }],
  };
  let updateArguments;
  let updateCount = 0;
  let modifiedCount = 1;
  Conversation.findOne = async (filter) => (
    filter.participantIds.equals(participantId) ? conversation : null
  );
  Conversation.updateOne = async (...args) => {
    updateCount += 1;
    updateArguments = args;
    return { matchedCount: 1, modifiedCount };
  };
  User.findById = () => ({ select: async () => ({ role: 'owner' }) });

  try {
    for (const { duration, expectedDuration, expectedExpiryMs } of [
      { expectedDuration: '24h', expectedExpiryMs: 24 * 60 * 60 * 1000 },
      { duration: '1h', expectedDuration: '1h', expectedExpiryMs: 60 * 60 * 1000 },
      { duration: '24h', expectedDuration: '24h', expectedExpiryMs: 24 * 60 * 60 * 1000 },
      { duration: '7d', expectedDuration: '7d', expectedExpiryMs: 7 * 24 * 60 * 60 * 1000 },
      { duration: 'always', expectedDuration: 'always', expectedExpiryMs: null },
    ]) {
      const response = createResponse();
      await setConversationMessagePin({
        params: { id: conversationId.toString(), messageId: messageId.toString() },
        body: duration ? { pinned: true, duration } : { pinned: true },
        user: { _id: participantId, role: 'user', isActive: true },
      }, response, (error) => { throw error; });

      assert.equal(response.body.success, true);
      assert.equal(response.body.pinnedMessage.id, messageId.toString());
      assert.ok(response.body.pinnedMessage.pinnedAt instanceof Date);
      assert.equal(response.body.pinnedMessage.pinnedDuration, expectedDuration);
      assert.equal(response.body.pinnedMessage.pinnedBy, participantId.toString());
      if (expectedExpiryMs === null) {
        assert.equal(response.body.pinnedMessage.pinnedExpiresAt, null);
      } else {
        assert.equal(
          response.body.pinnedMessage.pinnedExpiresAt.getTime() - response.body.pinnedMessage.pinnedAt.getTime(),
          expectedExpiryMs
        );
      }
      assert.deepEqual(updateArguments[0].messages, { $elemMatch: { _id: messageId } });
      assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedBy'], participantId);
      assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedDuration'], expectedDuration);
      assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedExpiresAt'], response.body.pinnedMessage.pinnedExpiresAt);
      assert.deepEqual(updateArguments[2].arrayFilters, [{ 'targetMessage._id': messageId }]);
    }

    const unpinResponse = createResponse();
    await setConversationMessagePin({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      body: { pinned: false },
      user: { _id: participantId, role: 'user', isActive: true },
    }, unpinResponse, (error) => { throw error; });
    assert.equal(unpinResponse.body.pinnedMessage.pinnedAt, null);
    assert.equal(unpinResponse.body.pinnedMessage.pinnedBy, null);
    assert.equal(unpinResponse.body.pinnedMessage.pinnedExpiresAt, null);
    assert.equal(unpinResponse.body.pinnedMessage.pinnedDuration, null);
    assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedAt'], null);
    assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedExpiresAt'], null);
    assert.equal(updateArguments[1].$set['messages.$[targetMessage].pinnedDuration'], null);

    const invalidDurationResponse = createResponse();
    await setConversationMessagePin({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      body: { pinned: true, duration: 'forever' },
      user: { _id: participantId, role: 'user', isActive: true },
    }, invalidDurationResponse, (error) => { throw error; });
    assert.equal(invalidDurationResponse.statusCode, 400);

    const outsiderResponse = createResponse();
    await setConversationMessagePin({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      body: { pinned: true },
      user: { _id: outsiderId, role: 'user', isActive: true },
    }, outsiderResponse, (error) => { throw error; });
    assert.equal(outsiderResponse.statusCode, 404);
    assert.equal(updateCount, 6);

    modifiedCount = 0;
    const unchangedResponse = createResponse();
    await setConversationMessagePin({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      body: { pinned: true },
      user: { _id: participantId, role: 'user', isActive: true },
    }, unchangedResponse, (error) => { throw error; });
    assert.equal(unchangedResponse.statusCode, 409);
    assert.equal(unchangedResponse.body.success, false);
    assert.match(unchangedResponse.body.message, /could not be updated/i);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
  }
});

test('message deletion is sender-only and clears stored quote snapshots', async () => {
  const originals = {
    updateOne: Conversation.updateOne,
    findOne: Conversation.findOne,
    userFindById: User.findById,
  };
  const participantId = new mongoose.Types.ObjectId();
  const counterpartId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  let deletionFilter;
  let deletionPipeline;
  Conversation.findOne = async () => ({
    participantIds: [participantId, counterpartId],
    messages: [{ _id: messageId, senderId: participantId }],
  });
  User.findById = () => ({ select: async () => ({ role: 'owner' }) });
  let deletionCount = 0;
  Conversation.updateOne = async (filter, pipeline) => {
    deletionCount += 1;
    deletionFilter = filter;
    deletionPipeline = pipeline;
    return { matchedCount: 1 };
  };

  try {
    const response = createResponse();
    await deleteConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: participantId },
    }, response, (error) => { throw error; });

    assert.equal(response.body.success, true);
    assert.deepEqual(deletionFilter, {
      _id: conversationId,
      participantIds: participantId,
      messages: { $elemMatch: { _id: messageId, senderId: participantId } },
    });
    assert.equal(deletionPipeline[0].$set.messages.$filter.cond.$ne[1].toString(), messageId.toString());
    const replyCleanup = deletionPipeline[1].$set.messages.$map.in.$cond;
    assert.equal(replyCleanup[0].$eq[1].toString(), messageId.toString());
    assert.equal(replyCleanup[1].$mergeObjects[1].replyTo, null);

    Conversation.findOne = async () => ({
      participantIds: [participantId, counterpartId],
      messages: [{ _id: messageId, senderId: counterpartId }],
    });
    const receivedMessageResponse = createResponse();
    await deleteConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: participantId },
    }, receivedMessageResponse, (error) => { throw error; });
    assert.equal(receivedMessageResponse.statusCode, 403);
    assert.match(receivedMessageResponse.body.message, /only delete messages you sent/i);
    assert.equal(deletionCount, 1);

    Conversation.findOne = async () => null;
    const missingResponse = createResponse();
    await deleteConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: participantId },
    }, missingResponse, (error) => { throw error; });
    assert.equal(missingResponse.statusCode, 404);
    assert.equal(missingResponse.body.message, 'Message not found.');
  } finally {
    Conversation.updateOne = originals.updateOne;
    Conversation.findOne = originals.findOne;
    User.findById = originals.userFindById;
  }
});

test('message editing is sender-only and allows exactly five minutes but not one millisecond more', async () => {
  const originals = {
    findOne: Conversation.findOne,
    updateOne: Conversation.updateOne,
    userFindById: User.findById,
    dateNow: Date.now,
  };
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const fixedNow = new Date('2026-05-04T10:00:00.000Z').getTime();
  let updateCount = 0;
  const message = {
    _id: messageId,
    senderId,
    createdAt: new Date(fixedNow - 5 * 60 * 1000),
    text: 'Original',
  };
  const updates = [];
  Conversation.findOne = async () => ({
    participantIds: [senderId, recipientId],
    messages: [message],
  });
  Conversation.updateOne = async (...args) => {
    updates.push(args);
    updateCount += 1;
    return { matchedCount: 1 };
  };
  User.findById = () => ({ select: async () => ({ role: 'owner' }) });
  Date.now = () => fixedNow;

  try {
    const boundaryResponse = createResponse();
    await editConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: '  Edited at boundary  ' },
    }, boundaryResponse, (error) => { throw error; });

    assert.equal(boundaryResponse.statusCode, 200);
    assert.equal(boundaryResponse.body.editedMessage.text, 'Edited at boundary');
    assert.equal(boundaryResponse.body.editedMessage.editedAt.toISOString(), new Date(fixedNow).toISOString());
    assert.deepEqual(Object.keys(updates[0][1].$set).sort(), [
      'messages.$.editedAt',
      'messages.$.text',
    ]);
    assert.equal(updateCount, 2);

    message.createdAt = new Date(fixedNow - 5 * 60 * 1000 - 1);
    const expiredResponse = createResponse();
    await editConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: 'Too late' },
    }, expiredResponse, (error) => { throw error; });
    assert.equal(expiredResponse.statusCode, 403);
    assert.equal(updateCount, 2);

    message.createdAt = new Date(fixedNow - 60 * 1000);
    message.senderId = recipientId;
    const receivedResponse = createResponse();
    await editConversationMessage({
      params: { id: conversationId.toString(), messageId: messageId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: 'Not my message' },
    }, receivedResponse, (error) => { throw error; });
    assert.equal(receivedResponse.statusCode, 403);
    assert.match(receivedResponse.body.message, /only edit messages you sent/i);
    assert.equal(updateCount, 2);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
    Date.now = originals.dateNow;
  }
});

test('conversation reads return reply snapshots for quote navigation', async () => {
  const originals = {
    findOne: Conversation.findOne,
    updateOne: Conversation.updateOne,
    userFindById: User.findById,
    salonFind: Salon.find,
  };
  const viewerId = new mongoose.Types.ObjectId();
  const counterpartId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const sourceMessageId = new mongoose.Types.ObjectId();
  const deliveredAt = new Date('2026-01-02T03:04:06.000Z');
  const readAt = new Date('2026-01-02T03:04:07.000Z');
  const pinnedAt = new Date(Date.now() - 60 * 60 * 1000);
  const pinnedBy = new mongoose.Types.ObjectId();
  let readUpdate;
  const conversation = {
    _id: conversationId,
    participantIds: [viewerId, counterpartId],
    messages: [],
  };
  const populatedConversation = {
    _id: conversationId,
    participantIds: [
      { _id: viewerId, role: 'user' },
      { _id: counterpartId, name: 'Salon owner', role: 'owner' },
    ],
    messages: [{
      _id: messageId,
      senderId: viewerId,
      recipientId: counterpartId,
      text: 'Here is my reply.',
      replyTo: {
        messageId: sourceMessageId,
        senderId: counterpartId,
        text: 'The original message.',
        createdAt: new Date('2026-01-02T03:04:05.000Z'),
      },
      createdAt: new Date(),
      deliveredAt,
      readAt,
      pinnedAt,
      pinnedBy,
    }],
  };
  let findCount = 0;
  Conversation.findOne = () => {
    findCount += 1;
    if (findCount === 1) return Promise.resolve(conversation);
    return { populate: () => ({ lean: async () => populatedConversation }) };
  };
  Conversation.updateOne = async (...args) => {
    readUpdate = args;
    return { acknowledged: true };
  };
  User.findById = () => ({ select: async () => ({ role: 'owner' }) });
  Salon.find = () => ({ select() { return this; }, lean: async () => [] });

  try {
    const response = createResponse();
    await getConversation({
      params: { id: conversationId.toString() },
      user: { _id: viewerId, role: 'admin', isActive: true },
    }, response, (error) => { throw error; });

    assert.deepEqual(response.body.conversation.messages[0].replyTo, {
      messageId: sourceMessageId.toString(),
      senderId: counterpartId.toString(),
      text: 'The original message.',
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
    });
    assert.equal(response.body.conversation.messages[0].deliveredAt, deliveredAt);
    assert.equal(response.body.conversation.messages[0].readAt, readAt);
    assert.equal(response.body.conversation.messages[0].pinnedAt.getTime(), pinnedAt.getTime());
    assert.equal(response.body.conversation.messages[0].pinnedBy, pinnedBy.toString());
    assert.equal(response.body.conversation.messages[0].pinnedDuration, '24h');
    assert.equal(
      response.body.conversation.messages[0].pinnedExpiresAt.getTime(),
      pinnedAt.getTime() + 24 * 60 * 60 * 1000
    );
    assert.deepEqual(Object.keys(readUpdate[1].$set).sort(), [
      'messages.$[delivered].deliveredAt',
      'messages.$[read].readAt',
    ]);
    assert.equal(readUpdate[2].arrayFilters.length, 2);

    populatedConversation.messages[0].pinnedExpiresAt = new Date(Date.now() - 1);
    findCount = 0;
    const expiredResponse = createResponse();
    await getConversation({
      params: { id: conversationId.toString() },
      user: { _id: viewerId, role: 'admin', isActive: true },
    }, expiredResponse, (error) => { throw error; });
    assert.equal(expiredResponse.body.conversation.messages[0].pinnedAt, null);
    assert.equal(expiredResponse.body.conversation.messages[0].pinnedBy, null);
    assert.equal(expiredResponse.body.conversation.messages[0].pinnedExpiresAt, null);
    assert.equal(expiredResponse.body.conversation.messages[0].pinnedDuration, null);

    populatedConversation.messages[0].pinnedDuration = 'always';
    populatedConversation.messages[0].pinnedExpiresAt = null;
    findCount = 0;
    const alwaysPinnedResponse = createResponse();
    await getConversation({
      params: { id: conversationId.toString() },
      user: { _id: viewerId, role: 'admin', isActive: true },
    }, alwaysPinnedResponse, (error) => { throw error; });
    assert.equal(alwaysPinnedResponse.body.conversation.messages[0].pinnedAt.getTime(), pinnedAt.getTime());
    assert.equal(alwaysPinnedResponse.body.conversation.messages[0].pinnedDuration, 'always');
    assert.equal(alwaysPinnedResponse.body.conversation.messages[0].pinnedExpiresAt, null);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
    Salon.find = originals.salonFind;
  }
});

test('conversation details expose contact fields only to roles authorized to see them', async () => {
  const originals = {
    findOne: Conversation.findOne,
    updateOne: Conversation.updateOne,
    userFindById: User.findById,
    salonFind: Salon.find,
  };
  const viewerId = new mongoose.Types.ObjectId();
  const counterpartId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const salonId = new mongoose.Types.ObjectId();

  const readAs = async (viewerRole, counterpartRole, blockingSalons = [], counterpartActive = true) => {
    const conversation = {
      _id: conversationId,
      participantIds: [viewerId, counterpartId],
      messages: [],
    };
    const populated = {
      ...conversation,
      participantIds: [
        { _id: viewerId, role: viewerRole },
        {
          _id: counterpartId,
          name: 'Chat participant',
          role: counterpartRole,
          email: 'person@example.com',
          uid: 'C123',
          phone: '+14155550123',
          contactPhone: '+14155550124',
          isActive: counterpartActive,
        },
      ],
      messages: [{
        _id: messageId,
        senderId: viewerId,
        recipientId: counterpartId,
        text: 'Hello',
        createdAt: new Date(),
        readAt: null,
      }],
    };
    let findCount = 0;
    Conversation.findOne = () => {
      findCount += 1;
      if (findCount === 1) return Promise.resolve(conversation);
      return { populate: () => ({ lean: async () => populated }) };
    };
    Conversation.updateOne = async () => ({ acknowledged: true });
    User.findById = () => ({ select: async () => ({ role: counterpartRole }) });
    Salon.find = () => ({
      select() { return this; },
      lean: async () => blockingSalons,
    });

    const response = createResponse();
    await getConversation({
      params: { id: conversationId.toString() },
      user: { _id: viewerId, role: viewerRole, isActive: true },
    }, response, (error) => {
      throw error;
    });
    return response.body.conversation.participant;
  };

  try {
    const ownerView = await readAs('owner', 'user', [{ _id: new mongoose.Types.ObjectId() }]);
    assert.equal(ownerView.email, 'person@example.com');
    assert.equal(ownerView.contactPhone, undefined);
    assert.equal(ownerView.phone, undefined);
    assert.equal(ownerView.ownerBlockedSalonIds.length, 1);

    const customerView = await readAs('user', 'owner', [{
      _id: salonId,
      ownerId: counterpartId,
      name: 'Amit Saloon',
      phone: '+919876543210',
      isApproved: true,
      isActive: true,
    }]);
    assert.equal(customerView.email, 'person@example.com');
    assert.equal(customerView.contactPhone, '+14155550124');
    assert.deepEqual(customerView.salonNames, ['Amit Saloon']);
    assert.deepEqual(customerView.salonContacts, [{
      salonName: 'Amit Saloon',
      phone: '+919876543210',
    }]);
    assert.deepEqual(customerView.salonProfiles, [{
      id: salonId.toString(),
      name: 'Amit Saloon',
    }]);

    const adminView = await readAs('admin', 'owner', [{
      _id: salonId,
      ownerId: counterpartId,
      name: 'Amit Saloon',
      phone: '+919876543210',
      isApproved: true,
      isActive: true,
    }], false);
    assert.equal(adminView.uid, 'C123');
    assert.equal(adminView.contactPhone, '+14155550124');
    assert.equal(adminView.isActive, false);
    assert.deepEqual(adminView.salonNames, ['Amit Saloon']);
    assert.deepEqual(adminView.salonContacts, [{
      salonName: 'Amit Saloon',
      phone: '+919876543210',
    }]);
    assert.equal(adminView.salonProfiles, undefined);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
    Salon.find = originals.salonFind;
  }
});

test('message inbox returns conversations in ten-item pages', async () => {
  const originalFind = Conversation.find;
  const originalCountDocuments = Conversation.countDocuments;
  const userId = new mongoose.Types.ObjectId();
  let requestedSkip;
  let requestedLimit;
  const filter = {
    participantIds: userId,
    'messages.0': { $exists: true },
  };

  Conversation.countDocuments = async (query) => {
    assert.deepEqual(query, filter);
    return 25;
  };
  Conversation.find = (query) => {
    assert.deepEqual(query, filter);
    return {
      populate() { return this; },
      sort() { return this; },
      skip(value) { requestedSkip = value; return this; },
      limit(value) { requestedLimit = value; return this; },
      lean: async () => [],
    };
  };
  const response = createResponse();

  try {
    await getInbox({
      user: { _id: userId, role: 'user', isActive: true },
      query: { page: '2', limit: '10' },
    }, response, (error) => {
      throw error;
    });

    assert.equal(requestedSkip, 10);
    assert.equal(requestedLimit, 10);
    assert.equal(response.body.page, 2);
    assert.equal(response.body.pages, 3);
    assert.equal(response.body.total, 25);

    const invalidResponse = createResponse();
    await getInbox({
      user: { _id: userId, role: 'user', isActive: true },
      query: { page: '0', limit: '10' },
    }, invalidResponse, (error) => {
      throw error;
    });
    assert.equal(invalidResponse.statusCode, 400);
  } finally {
    Conversation.find = originalFind;
    Conversation.countDocuments = originalCountDocuments;
  }
});

test('message inbox marks messages delivered to the recipient device', async () => {
  const originals = {
    conversationFind: Conversation.find,
    conversationCountDocuments: Conversation.countDocuments,
    conversationUpdateMany: Conversation.updateMany,
    salonFind: Salon.find,
  };
  const recipientId = new mongoose.Types.ObjectId();
  const senderId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  let deliveryUpdate;
  Conversation.countDocuments = async () => 1;
  Conversation.find = () => ({
    populate() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    lean: async () => [{
      _id: conversationId,
      participantIds: [
        { _id: recipientId, role: 'user' },
        { _id: senderId, role: 'owner', name: 'Salon owner' },
      ],
      messages: [{
        _id: new mongoose.Types.ObjectId(),
        senderId,
        recipientId,
        text: 'Hello',
        createdAt: new Date(),
        deliveredAt: null,
        readAt: null,
      }],
    }],
  });
  Conversation.updateMany = async (...args) => {
    deliveryUpdate = args;
    return { acknowledged: true };
  };
  Salon.find = () => ({ select() { return this; }, lean: async () => [] });

  try {
    const response = createResponse();
    await getInbox({
      user: { _id: recipientId, role: 'user', isActive: true },
      query: {},
    }, response, (error) => { throw error; });

    assert.deepEqual(deliveryUpdate[0]._id.$in, [conversationId]);
    assert.equal(deliveryUpdate[0].participantIds, recipientId);
    assert.deepEqual(Object.keys(deliveryUpdate[1].$set), ['messages.$[message].deliveredAt']);
    assert.ok(deliveryUpdate[1].$set['messages.$[message].deliveredAt'] instanceof Date);
    assert.deepEqual(deliveryUpdate[2].arrayFilters, [{
      'message.recipientId': recipientId,
      'message.deliveredAt': null,
    }]);
  } finally {
    Conversation.find = originals.conversationFind;
    Conversation.countDocuments = originals.conversationCountDocuments;
    Conversation.updateMany = originals.conversationUpdateMany;
    Salon.find = originals.salonFind;
  }
});

test('message inbox normalizes populated owner IDs before salon lookup', async () => {
  const originals = {
    conversationFind: Conversation.find,
    conversationCountDocuments: Conversation.countDocuments,
    salonFind: Salon.find,
  };
  const viewerId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const salonId = new mongoose.Types.ObjectId();
  let salonQuery;
  Conversation.countDocuments = async () => 1;
  Conversation.find = () => ({
    populate() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return this; },
    lean: async () => [{
      _id: new mongoose.Types.ObjectId(),
      participantIds: [
        { _id: viewerId, role: 'user' },
        { _id: { _id: ownerId }, role: 'owner', name: 'Salon Owner', email: 'owner@example.test' },
      ],
      messages: [{
        _id: new mongoose.Types.ObjectId(),
        senderId: viewerId,
        recipientId: ownerId,
        text: 'Hello',
        createdAt: new Date(),
      }],
    }],
  });
  Salon.find = (query) => {
    salonQuery = query;
    return {
      select() { return this; },
      lean: async () => [{
        _id: salonId,
        ownerId,
        name: 'Amit Saloon',
        isApproved: true,
        isActive: true,
      }],
    };
  };
  const response = createResponse();
  try {
    await getInbox({
      user: { _id: viewerId, role: 'user', isActive: true },
      query: {},
    }, response, (error) => { throw error; });

    assert.deepEqual(salonQuery.ownerId.$in, [ownerId.toString()]);
    assert.deepEqual(response.body.conversations[0].participant.salonProfiles, [{
      id: salonId.toString(),
      name: 'Amit Saloon',
    }]);
  } finally {
    Conversation.find = originals.conversationFind;
    Conversation.countDocuments = originals.conversationCountDocuments;
    Salon.find = originals.salonFind;
  }
});

test('navigation unread count represents chats, while inbox items keep per-message counts', async () => {
  const originalAggregate = Conversation.aggregate;
  const userId = new mongoose.Types.ObjectId();
  Conversation.aggregate = async (pipeline) => {
    assert.deepEqual(pipeline[0].$match, {
      participantIds: userId,
      messages: { $elemMatch: { recipientId: userId, readAt: null } },
    });
    assert.deepEqual(pipeline[1], { $count: 'count' });
    assert.equal(pipeline.some((stage) => stage.$unwind), false);
    return [{ count: 1 }];
  };
  const response = createResponse();

  try {
    await getUnreadMessages({ user: { _id: userId } }, response, (error) => {
      throw error;
    });

    assert.equal(response.body.unreadCount, 1);
  } finally {
    Conversation.aggregate = originalAggregate;
  }
});

test('admin recipient search includes account identifiers and contact numbers only for admins', async () => {
  const originalFind = User.find;
  const adminId = new mongoose.Types.ObjectId();
  const resultRows = [{ name: 'Customer', role: 'user', uid: 'C123' }];
  const response = createResponse();
  let filter;
  let selectedFields;

  User.find = (query) => {
    filter = query;
    return {
      select(fields) {
        selectedFields = fields;
        return this;
      },
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      lean: async () => resultRows,
    };
  };

  try {
    await listRecipients({
      user: { _id: adminId, role: 'admin' },
      query: { search: '+1 (415) 555-0123' },
    }, response, (error) => {
      throw error;
    });

    assert.deepEqual(filter.$or.map((entry) => Object.keys(entry)[0]), [
      'name',
      'uid',
      'email',
      'contactPhone',
      'phone',
      'contactPhone',
      'phone',
    ]);
    assert.ok(filter.$or.some((entry) => entry.phone?.source === '14155550123'));
    assert.match(selectedFields, /email/);
    assert.match(selectedFields, /contactPhone/);
    assert.match(selectedFields, /phone/);
    assert.equal(response.body.recipients, resultRows);

    await listRecipients({
      user: { _id: adminId, role: 'user' },
      query: { search: '+1 (415) 555-0123' },
    }, createResponse(), (error) => {
      throw error;
    });
    assert.deepEqual(filter.$or.map((entry) => Object.keys(entry)[0]), ['name', 'uid']);
    assert.doesNotMatch(selectedFields, /email|contactPhone|phone/);
  } finally {
    User.find = originalFind;
  }
});

test('sending a chat message keeps only the latest ten messages', async () => {
  const originalFindOne = Conversation.findOne;
  const originalFindOneAndUpdate = Conversation.findOneAndUpdate;
  const originalUpdateOne = Conversation.updateOne;
  const originalUserFindOne = User.findOne;
  const originalSendPushToUsers = webPush.sendPushToUsers;
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const pushes = [];
  let updateFilter;
  let update;

  Conversation.findOne = async () => ({
    _id: conversationId,
    participantIds: [senderId, recipientId],
  });
  Conversation.findOneAndUpdate = async (filter, changes) => {
    updateFilter = filter;
    update = changes;
    return {
      messages: changes.$push.messages.$each,
    };
  };
  Conversation.updateOne = async () => ({ matchedCount: 1 });
  User.findOne = () => ({
    select: async () => ({ _id: recipientId, isActive: true, role: 'owner' }),
  });
  webPush.sendPushToUsers = async (notifications) => { pushes.push(notifications); };
  const response = createResponse();

  try {
    await sendConversationMessage({
      params: { id: conversationId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: '  Hello  ', clientCreatedAt: '2026-01-02T03:04:05.000Z' },
    }, response, (error) => {
      throw error;
    });

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.sentMessage.text, 'Hello');
    assert.deepEqual(updateFilter.participantIds.$all, [senderId, recipientId]);
    assert.equal(update.$push.messages.$slice, -10);
    assert.deepEqual(update.$push.messages.$sort, { createdAt: 1, _id: 1 });
    assert.equal(response.body.sentMessage.createdAt.toISOString(), '2026-01-02T03:04:05.000Z');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0][0].conversationId, conversationId.toString());
  } finally {
    Conversation.findOne = originalFindOne;
    Conversation.findOneAndUpdate = originalFindOneAndUpdate;
    Conversation.updateOne = originalUpdateOne;
    User.findOne = originalUserFindOne;
    webPush.sendPushToUsers = originalSendPushToUsers;
  }
});

test('starting a chat includes a bounded message preview in the recipient device push', async () => {
  const originals = {
    findOneAndUpdate: Conversation.findOneAndUpdate,
    updateOne: Conversation.updateOne,
    userFindOne: User.findOne,
    sendPushToUsers: webPush.sendPushToUsers,
  };
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const pushes = [];
  Conversation.findOneAndUpdate = async (_filter, update) => {
    if (update.$setOnInsert) {
      return { _id: conversationId, messages: [] };
    }
    return {
      _id: conversationId,
      messages: update.$push.messages.$each,
    };
  };
  Conversation.updateOne = async () => ({ matchedCount: 1 });
  User.findOne = () => ({
    select: async () => ({ _id: recipientId, isActive: true, role: 'owner' }),
  });
  webPush.sendPushToUsers = async (notifications) => { pushes.push(notifications); };

  try {
    const response = createResponse();
    await startConversation({
      body: { recipientId: recipientId.toString(), message: 'A private message body.' },
      user: { _id: senderId, name: 'Customer One', role: 'user', isActive: true },
    }, response, (error) => { throw error; });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(response.statusCode, 201);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0][0].userId, recipientId);
    assert.equal(pushes[0][0].conversationId, conversationId.toString());
    assert.equal(pushes[0][0].title, 'New message from Customer One');
    assert.equal(pushes[0][0].message, 'A private message body.');

    const longMessage = 'A private message 🌟 '.repeat(20);
    await startConversation({
      body: { recipientId: recipientId.toString(), message: longMessage },
      user: { _id: senderId, name: 'Customer One', role: 'user', isActive: true },
    }, createResponse(), (error) => { throw error; });
    await new Promise((resolve) => setImmediate(resolve));

    const longPreview = pushes[1][0].message;
    assert.ok(longPreview.length <= 140);
    assert.ok(longPreview.endsWith('...'));
    assert.ok(longPreview.includes('🌟'));
    assert.doesNotMatch(longPreview, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  } finally {
    Conversation.findOneAndUpdate = originals.findOneAndUpdate;
    Conversation.updateOne = originals.updateOne;
    User.findOne = originals.userFindOne;
    webPush.sendPushToUsers = originals.sendPushToUsers;
  }
});

test('retrying a queued message returns the existing message instead of appending a duplicate', async () => {
  const originals = {
    findOne: Conversation.findOne,
    findOneAndUpdate: Conversation.findOneAndUpdate,
    updateOne: Conversation.updateOne,
    userFindById: User.findById,
    sendPushToUsers: webPush.sendPushToUsers,
  };
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const messageId = new mongoose.Types.ObjectId();
  const createdAt = new Date();
  let updateCount = 0;
  Conversation.findOne = async () => ({
    _id: conversationId,
    participantIds: [senderId, recipientId],
    messages: [{
      _id: messageId,
      senderId,
      recipientId,
      clientMessageId: 'offline-retry-1',
      text: 'Saved message',
      createdAt,
      readAt: null,
    }],
  });
  Conversation.findOneAndUpdate = async () => {
    updateCount += 1;
    return null;
  };
  Conversation.updateOne = async () => ({ matchedCount: 1 });
  User.findById = () => ({
    select: async () => ({ _id: recipientId, isActive: true, role: 'owner' }),
  });
  let pushCount = 0;
  webPush.sendPushToUsers = async () => { pushCount += 1; };

  try {
    const response = createResponse();
    await sendConversationMessage({
      params: { id: conversationId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: 'Saved message', clientMessageId: 'offline-retry-1' },
    }, response, (error) => { throw error; });

    assert.equal(response.statusCode, 201);
    assert.equal(response.body.sentMessage.id, messageId.toString());
    assert.equal(response.body.sentMessage.clientMessageId, 'offline-retry-1');
    assert.equal(updateCount, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(pushCount, 0);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.findOneAndUpdate = originals.findOneAndUpdate;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
    webPush.sendPushToUsers = originals.sendPushToUsers;
  }
});

test('reply messages store a snapshot and reference only a message in the same conversation', async () => {
  const originals = {
    findOne: Conversation.findOne,
    findOneAndUpdate: Conversation.findOneAndUpdate,
    userFindById: User.findById,
  };
  const senderId = new mongoose.Types.ObjectId();
  const recipientId = new mongoose.Types.ObjectId();
  const conversationId = new mongoose.Types.ObjectId();
  const originalMessageId = new mongoose.Types.ObjectId();
  const sentMessageId = new mongoose.Types.ObjectId();
  const originalMessage = {
    _id: originalMessageId,
    senderId: recipientId,
    recipientId: senderId,
    text: 'Original message',
    createdAt: new Date('2026-01-02T03:04:05.000Z'),
  };
  let update;
  Conversation.findOne = async () => ({
    _id: conversationId,
    participantIds: [senderId, recipientId],
    messages: [originalMessage],
  });
  Conversation.findOneAndUpdate = async (_filter, changes) => {
    update = changes;
    return { messages: changes.$push.messages.$each };
  };
  Conversation.updateOne = async () => ({ matchedCount: 1 });
  User.findById = () => ({
    select: async () => ({ _id: recipientId, isActive: true, role: 'owner' }),
  });

  try {
    const response = createResponse();
    await sendConversationMessage({
      params: { id: conversationId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: 'Reply message', replyToMessageId: originalMessageId.toString() },
    }, response, (error) => { throw error; });

    assert.equal(response.statusCode, 201);
    assert.equal(update.$push.messages.$each[0].replyTo.messageId, originalMessageId);
    assert.equal(response.body.sentMessage.replyTo.messageId, originalMessageId.toString());
    assert.equal(response.body.sentMessage.replyTo.senderId, recipientId.toString());
    assert.equal(response.body.sentMessage.replyTo.text, 'Original message');
    assert.equal(response.body.sentMessage.replyTo.createdAt.toISOString(), '2026-01-02T03:04:05.000Z');

    const invalidReferenceResponse = createResponse();
    await sendConversationMessage({
      params: { id: conversationId.toString() },
      user: { _id: senderId, role: 'user', isActive: true },
      body: { message: 'Reply to a missing message', replyToMessageId: new mongoose.Types.ObjectId().toString() },
    }, invalidReferenceResponse, (error) => { throw error; });
    assert.equal(invalidReferenceResponse.statusCode, 400);
    assert.match(invalidReferenceResponse.body.message, /no longer available/i);
  } finally {
    Conversation.findOne = originals.findOne;
    Conversation.findOneAndUpdate = originals.findOneAndUpdate;
    Conversation.updateOne = originals.updateOne;
    User.findById = originals.userFindById;
  }
});
