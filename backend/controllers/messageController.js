const mongoose = require('mongoose');
const Booking = require('../models/booking');
const Conversation = require('../models/conversation');
const Salon = require('../models/salon');
const User = require('../models/user');
const webPush = require('../utils/webPush');

const participantFields = 'name email role uid contactPhone phone profileImage isActive isDeleted';
const getParticipantFields = (role) => `${participantFields}${role === 'admin' ? ' +deletedAccountSnapshot' : ''}`;
const validMessage = (value) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 2000;
const validClientMessageId = (value) => value === undefined || value === null || value === '' ||
  (typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value));
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MESSAGE_PUSH_PREVIEW_LENGTH = 140;
const MESSAGE_EDIT_WINDOW_MS = 5 * 60 * 1000;
const MESSAGE_PIN_DURATIONS = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  always: null,
};

const messagePushPreview = (message) => {
  const normalizedMessage = message.replace(/\s+/g, ' ').trim();
  if (normalizedMessage.length <= MESSAGE_PUSH_PREVIEW_LENGTH) return normalizedMessage;

  let preview = '';
  for (const character of normalizedMessage) {
    if (preview.length + character.length > MESSAGE_PUSH_PREVIEW_LENGTH - 3) break;
    preview += character;
  }
  return `${preview.trimEnd()}...`;
};

const getParticipantKey = (firstId, secondId) => [firstId.toString(), secondId.toString()].sort().join(':');
const getObjectIdString = (value) => {
  let candidate = value;
  while (candidate && typeof candidate === 'object' && typeof candidate.toHexString !== 'function') {
    const nestedId = candidate._id || candidate.id;
    if (!nestedId || nestedId === candidate) return null;
    candidate = nestedId;
  }
  return mongoose.isObjectIdOrHexString(candidate) ? candidate.toString() : null;
};
const presentReplyTo = (replyTo) => replyTo?.messageId
  ? {
    messageId: replyTo.messageId.toString(),
    senderId: replyTo.senderId.toString(),
    text: replyTo.text,
    createdAt: replyTo.createdAt,
  }
  : null;
const presentPinMetadata = (message) => {
  const pinnedAt = message.pinnedAt ? new Date(message.pinnedAt) : null;
  if (!pinnedAt || !Number.isFinite(pinnedAt.getTime())) {
    return { pinnedAt: null, pinnedBy: null, pinnedExpiresAt: null, pinnedDuration: null };
  }
  const pinnedDuration = Object.prototype.hasOwnProperty.call(MESSAGE_PIN_DURATIONS, message.pinnedDuration)
    ? message.pinnedDuration
    : '24h';
  if (pinnedDuration === 'always') {
    return {
      pinnedAt,
      pinnedBy: message.pinnedBy?.toString() || null,
      pinnedExpiresAt: null,
      pinnedDuration,
    };
  }
  const pinnedExpiresAt = message.pinnedExpiresAt
    ? new Date(message.pinnedExpiresAt)
    : new Date(pinnedAt.getTime() + MESSAGE_PIN_DURATIONS[pinnedDuration]);
  if (!Number.isFinite(pinnedExpiresAt.getTime()) || pinnedExpiresAt.getTime() <= Date.now()) {
    return { pinnedAt: null, pinnedBy: null, pinnedExpiresAt: null, pinnedDuration: null };
  }
  return {
    pinnedAt,
    pinnedBy: message.pinnedBy?.toString() || null,
    pinnedExpiresAt,
    pinnedDuration,
  };
};
const presentSentMessage = (message, senderId, recipientId) => ({
  id: message._id.toString(),
  senderId: senderId.toString(),
  recipientId: recipientId.toString(),
  text: message.text,
  ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
  replyTo: presentReplyTo(message.replyTo),
  createdAt: message.createdAt,
  editedAt: message.editedAt || null,
  deliveredAt: message.deliveredAt || null,
  readAt: message.readAt || null,
  ...presentPinMetadata(message),
});

const getOrCreateConversation = async (firstId, secondId) => {
  const participantIds = [firstId, secondId].sort((left, right) => left.toString().localeCompare(right.toString()));
  const participantKey = getParticipantKey(firstId, secondId);
  try {
    return await Conversation.findOneAndUpdate(
      { participantKey },
      { $setOnInsert: { participantIds, participantKey, messages: [] } },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
    return Conversation.findOne({ participantKey });
  }
};

const updateLatestMessageMetadata = async (conversationId, message) => {
  const result = await Conversation.updateOne(
    { _id: conversationId },
    [{
      $set: {
        lastMessage: {
          $cond: [
            {
              $or: [
                { $eq: [{ $ifNull: ['$lastMessageAt', null] }, null] },
                { $lte: ['$lastMessageAt', message.createdAt] },
              ],
            },
            message.text,
            '$lastMessage',
          ],
        },
        lastMessageAt: {
          $cond: [
            {
              $or: [
                { $eq: [{ $ifNull: ['$lastMessageAt', null] }, null] },
                { $lte: ['$lastMessageAt', message.createdAt] },
              ],
            },
            message.createdAt,
            '$lastMessageAt',
          ],
        },
        lastMessageSenderId: {
          $cond: [
            {
              $or: [
                { $eq: [{ $ifNull: ['$lastMessageAt', null] }, null] },
                { $lte: ['$lastMessageAt', message.createdAt] },
              ],
            },
            message.senderId,
            '$lastMessageSenderId',
          ],
        },
      },
    }]
  );
  if (!result.matchedCount) {
    throw new Error('The conversation could not be updated. Please try again.');
  }
};

const appendMessage = async (
  conversation,
  senderId,
  recipientId,
  text,
  replyToMessage = null,
  clientMessageId = '',
  clientCreatedAt = null
) => {
  if (clientMessageId) {
    const existingMessage = conversation.messages.find((item) =>
      item.clientMessageId === clientMessageId && item.senderId.equals(senderId)
    );
    if (existingMessage) {
      await updateLatestMessageMetadata(conversation._id, existingMessage);
      return { message: existingMessage, created: false };
    }
  }
  const message = {
    _id: new mongoose.Types.ObjectId(),
    senderId,
    recipientId,
    text: text.trim(),
    createdAt: clientCreatedAt || new Date(),
    readAt: null,
  };
  if (clientMessageId) message.clientMessageId = clientMessageId;
  if (replyToMessage) {
    message.replyTo = {
      messageId: replyToMessage._id,
      senderId: replyToMessage.senderId,
      text: replyToMessage.text,
      createdAt: replyToMessage.createdAt,
    };
  }
  const filter = { _id: conversation._id, participantIds: { $all: [senderId, recipientId] } };
  if (clientMessageId) filter['messages.clientMessageId'] = { $ne: clientMessageId };
  const updated = await Conversation.findOneAndUpdate(
    filter,
    {
      $push: {
        messages: {
          $each: [message],
          $sort: { createdAt: 1, _id: 1 },
          $slice: -10,
        },
      },
    },
    { new: true, runValidators: true }
  );
  if (!updated && clientMessageId) {
    const currentConversation = await Conversation.findOne({ _id: conversation._id });
    const existingMessage = currentConversation?.messages.find((item) =>
      item.clientMessageId === clientMessageId && item.senderId.equals(senderId)
    );
    if (existingMessage) {
      await updateLatestMessageMetadata(conversation._id, existingMessage);
      return { message: existingMessage, created: false };
    }
  }
  if (!updated) throw new Error('The conversation could not be updated. Please try again.');
  await updateLatestMessageMetadata(conversation._id, message);
  const savedMessage = updated.messages.find((item) => item._id.equals(message._id));
  if (!savedMessage) throw new Error('The sent message could not be confirmed. Please try again.');
  return { message: savedMessage, created: true };
};

const getClientCreatedAt = (value) => {
  if (value === undefined || value === null || value === '') return new Date();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const parsedAt = new Date(value);
  if (Number.isNaN(parsedAt.getTime())) return null;
  return parsedAt.getTime() <= Date.now() ? parsedAt : new Date();
};

const notifyMessageRecipient = (recipientId, senderName, conversationId, messageId, messageText) => {
  setImmediate(() => {
    webPush.sendPushToUsers([{
      userId: recipientId,
      id: String(messageId),
      conversationId: String(conversationId),
      title: `New message from ${senderName || 'Someone'}`,
      message: messagePushPreview(messageText),
    }]).catch((error) => {
      console.error('Could not send device notification for message:', error.message);
    });
  });
};

const getUnreadCount = async (userId, adminIds) => {
  const participantFilter = adminIds
    ? { $all: [userId], $in: adminIds }
    : userId;
  const [result] = await Conversation.aggregate([
    {
      $match: {
        participantIds: participantFilter,
        messages: { $elemMatch: { recipientId: userId, readAt: null } },
      },
    },
    { $count: 'count' },
  ]);
  return result?.count || 0;
};

const addOwnerSalonDetails = async (items, viewerRole, getOwnerId) => {
  if (!['admin', 'user'].includes(viewerRole)) return items;
  const ownerIds = [...new Set(items
    .map(getOwnerId)
    .map(getObjectIdString)
    .filter(Boolean))];
  if (!ownerIds.length) return items;

  const salonQuery = { ownerId: { $in: ownerIds } };
  if (viewerRole === 'admin') salonQuery.phone = { $nin: ['', null] };
  const salons = await Salon.find(salonQuery)
    .select('_id ownerId name phone isApproved isActive')
    .lean();
  const salonsByOwner = new Map();
  for (const salon of salons) {
    const ownerId = getObjectIdString(salon.ownerId);
    const salonId = getObjectIdString(salon._id);
    if (!ownerId || !salonId) continue;
    salonsByOwner.set(ownerId, [
      ...(salonsByOwner.get(ownerId) || []),
      {
        id: salonId,
        salonName: salon.name,
        isApproved: salon.isApproved,
        isActive: salon.isActive,
        ...(salon.phone ? { phone: salon.phone } : {}),
      },
    ]);
  }

  return items.map((item) => {
    const ownerId = getObjectIdString(getOwnerId(item));
    const salonsForOwner = ownerId ? salonsByOwner.get(ownerId) : null;
    if (!salonsForOwner?.length) return item;
    const salonDetails = {
      salonNames: salonsForOwner.map(({ salonName }) => salonName),
      salonContacts: salonsForOwner
        .filter(({ phone }) => phone)
        .map(({ salonName, phone }) => ({ salonName, phone })),
      salonProfiles: salonsForOwner
        .filter(({ isApproved, isActive }) => isApproved && isActive)
        .map(({ id, salonName }) => ({ id, name: salonName })),
    };
    if (item.role === 'owner') return { ...item, ...salonDetails };
    if (Array.isArray(item.participantIds)) {
      return {
        ...item,
        participantIds: item.participantIds.map((participant) =>
          getObjectIdString(participant) === ownerId
            ? { ...participant, ...salonDetails }
            : participant
        ),
      };
    }
    return { ...item, ...salonDetails };
  });
};

const presentConversation = (conversation, userId, viewerRole) => {
  const counterpart = conversation.participantIds.find((participant) => {
    const participantId = participant?._id || participant;
    return participantId && participantId.toString() !== userId.toString();
  });
  let visibleParticipant = null;
  if (counterpart?._id) {
    const {
      _id,
      name,
      role,
      profileImage,
      email,
      uid,
      contactPhone,
      phone,
      isActive,
      isDeleted,
      deletedAccountSnapshot,
      ownerBlockedSalonIds,
      salonNames,
      salonContacts,
      salonProfiles,
    } = counterpart;
    visibleParticipant = {
      _id,
      name: isDeleted ? 'Deleted account' : name,
      role,
      profileImage: isDeleted ? undefined : profileImage,
      isDeleted: Boolean(isDeleted),
    };
    if (email) visibleParticipant.email = email;
    if (viewerRole === 'admin') {
      if (isDeleted && deletedAccountSnapshot) {
        visibleParticipant.deletedAccountSnapshot = deletedAccountSnapshot;
        visibleParticipant.name = deletedAccountSnapshot.name;
        visibleParticipant.email = deletedAccountSnapshot.email || '';
        visibleParticipant.uid = deletedAccountSnapshot.uid || '';
      } else if (uid) visibleParticipant.uid = uid;
      if (contactPhone || phone) visibleParticipant.contactPhone = contactPhone || phone;
      visibleParticipant.isActive = isActive;
    }
    if (viewerRole === 'admin' || viewerRole === 'user') {
      if (role === 'owner' && salonNames?.length) visibleParticipant.salonNames = salonNames;
      if (role === 'owner' && salonContacts?.length) {
        visibleParticipant.salonContacts = salonContacts;
      }
      if (role === 'owner' && isActive !== false && salonProfiles?.length) {
        visibleParticipant.salonProfiles = salonProfiles;
      }
      if (viewerRole === 'user' && role === 'owner' && (contactPhone || phone)) {
        visibleParticipant.contactPhone = contactPhone || phone;
      }
    }
    if (viewerRole === 'owner' && role === 'user') {
      visibleParticipant.ownerBlockedSalonIds = ownerBlockedSalonIds || [];
    }
  }
  const messages = conversation.messages.map((message) => ({
    id: message._id.toString(),
    ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
    senderId: message.senderId.toString(),
    recipientId: message.recipientId.toString(),
    text: message.text,
    replyTo: presentReplyTo(message.replyTo),
    createdAt: message.createdAt,
    editedAt: message.editedAt || null,
    deliveredAt: message.deliveredAt,
    readAt: message.readAt,
    ...presentPinMetadata(message),
  })).sort((first, second) =>
    new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime() ||
    first.id.localeCompare(second.id)
  );
  return {
    id: conversation._id.toString(),
    participant: visibleParticipant,
    messages,
    lastMessage: conversation.lastMessage || '',
    lastMessageAt: conversation.lastMessageAt || conversation.updatedAt,
    lastMessageSenderId: conversation.lastMessageSenderId?.toString() || '',
    unreadCount: messages.filter((message) => message.recipientId === userId.toString() && !message.readAt).length,
  };
};

const sendTo = async (req, res, next, recipient) => {
  try {
    if (!validMessage(req.body.message)) {
      return res.status(400).json({ success: false, message: 'Write a message of 1 to 2000 characters.' });
    }
    if (!validClientMessageId(req.body.clientMessageId)) {
      return res.status(400).json({ success: false, message: 'Invalid message sync identifier.' });
    }
    const clientCreatedAt = getClientCreatedAt(req.body.clientCreatedAt);
    if (!clientCreatedAt) {
      return res.status(400).json({ success: false, message: 'Invalid message timestamp.' });
    }
    if (!recipient || (!recipient.isActive && req.user.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'The other account is unavailable.' });
    }
    if (!req.user.isActive && recipient.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Restricted accounts can only contact the administrator.' });
    }
    if (recipient._id.equals(req.user._id)) {
      return res.status(400).json({ success: false, message: 'You cannot message yourself.' });
    }

    const conversation = await getOrCreateConversation(req.user._id, recipient._id);
    const { message, created } = await appendMessage(
      conversation,
      req.user._id,
      recipient._id,
      req.body.message,
      null,
      req.body.clientMessageId || '',
      clientCreatedAt
    );
    if (created) {
      notifyMessageRecipient(
        recipient._id,
        req.user.name,
        conversation._id,
        message._id,
        message.text
      );
    }
    return res.status(201).json({
      success: true,
      message: 'Message sent.',
      conversationId: conversation._id.toString(),
      sentMessage: presentSentMessage(message, req.user._id, recipient._id),
    });
  } catch (error) {
    return next(error);
  }
};

const messageSalonOwner = async (req, res, next) => {
  try {
    if (req.user.role !== 'user') {
      return res.status(403).json({ success: false, message: 'Only customers can message a salon from its booking panel.' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid salon.' });
    }
    const salon = await Salon.findOne({
      _id: req.params.id,
      isApproved: true,
      isActive: true,
      isDeleted: { $ne: true },
    }).select('+blockedCustomerIds').populate('ownerId', '_id isActive');
    if (!salon) return res.status(404).json({ success: false, message: 'Salon not found.' });
    if (salon.blockedCustomerIds.some((customerId) => customerId.equals(req.user._id))) {
      return res.status(403).json({ success: false, message: 'This salon has blocked messaging from your account.' });
    }
    return sendTo(req, res, next, salon.ownerId);
  } catch (error) {
    return next(error);
  }
};

const messageBookingCustomer = async (req, res, next) => {
  try {
    if (!['owner', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Only the salon owner or admin can message this booking customer.' });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid booking.' });
    }
    const booking = await Booking.findById(req.params.id)
      .populate('userId', '_id isActive')
      .populate('salonId', 'ownerId');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });

    const isOwningSalon = req.user.role === 'owner' && booking.salonId?.ownerId?.equals(req.user._id);
    if (!isOwningSalon && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'You cannot message this booking customer.' });
    }
    if (req.user.role === 'owner') {
      const salon = await Salon.findById(booking.salonId._id).select('+blockedCustomerIds');
      if (salon?.blockedCustomerIds.some((customerId) => customerId.equals(booking.userId._id))) {
        return res.status(403).json({ success: false, message: 'This customer is blocked from messaging your salon.' });
      }
    }
    return sendTo(req, res, next, booking.userId);
  } catch (error) {
    return next(error);
  }
};

const startAdminConversation = async (req, res, next) => {
  try {
    const admin = await User.findOne({ role: 'admin', isActive: true }).select('_id role');
    if (!admin) return res.status(503).json({ success: false, message: 'Admin messaging is currently unavailable.' });
    if (req.body.message) return sendTo(req, res, next, admin);
    const conversation = await getOrCreateConversation(req.user._id, admin._id);
    return res.json({ success: true, conversationId: conversation._id.toString() });
  } catch (error) {
    return next(error);
  }
};

const startConversation = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.body.recipientId)) {
      return res.status(400).json({ success: false, message: 'Choose a valid account.' });
    }
    const allowedRoles = req.user.role === 'admin'
      ? ['user', 'owner']
      : req.user.role === 'user'
        ? ['owner', 'admin']
        : req.user.role === 'owner'
          ? ['user', 'admin']
          : [];
    if (!allowedRoles.length) {
      return res.status(403).json({ success: false, message: 'You cannot start this conversation.' });
    }
    const recipientQuery = {
      _id: req.body.recipientId,
      role: { $in: allowedRoles },
    };
    if (req.user.role !== 'admin') recipientQuery.isActive = true;
    const recipient = await User.findOne(recipientQuery).select('_id isActive role');
    return sendTo(req, res, next, recipient);
  } catch (error) {
    return next(error);
  }
};

const listRecipients = async (req, res, next) => {
  try {
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 80) : '';
    const allowedRoles = req.user.role === 'admin'
      ? ['user', 'owner']
      : req.user.role === 'user'
        ? ['owner', 'admin']
        : req.user.role === 'owner'
          ? ['user', 'admin']
          : [];
    const filter = {
      _id: { $ne: req.user._id },
      role: { $in: allowedRoles },
    };
    if (req.user.role !== 'admin') filter.isActive = true;
    if (search) {
      const matcher = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: matcher }, { uid: matcher }];
      if (req.user.role === 'admin') {
        filter.$or.push({ email: matcher }, { contactPhone: matcher }, { phone: matcher });
        const phoneDigits = search.replace(/\D/g, '');
        if (phoneDigits.length >= 4) {
          const digitsMatcher = new RegExp(escapeRegex(phoneDigits), 'i');
          filter.$or.push({ contactPhone: digitsMatcher }, { phone: digitsMatcher });
        }
      }
    }
    const fields = req.user.role === 'admin'
      ? 'name email role uid contactPhone phone profileImage isActive'
      : 'name role profileImage';
    const recipients = await User.find(filter)
      .select(fields)
      .sort({ name: 1, _id: 1 })
      .limit(40)
      .lean();
    if (req.user.role === 'admin') {
      const recipientsWithSalonContacts = await addOwnerSalonDetails(
        recipients,
        req.user.role,
        (recipient) => recipient.role === 'owner' ? recipient._id : null
      );
      return res.json({ success: true, recipients: recipientsWithSalonContacts });
    }
    if (req.user.role === 'user') {
      const recipientsWithSalonNames = await addOwnerSalonDetails(
        recipients,
        req.user.role,
        (recipient) => recipient.role === 'owner' ? recipient._id : null
      );
      return res.json({ success: true, recipients: recipientsWithSalonNames });
    }
    if (req.user.role === 'owner') {
      const ownerSalons = await Salon.find({ ownerId: req.user._id })
        .select('+blockedCustomerIds')
        .lean();
      const blockedByCustomer = new Map();
      for (const salon of ownerSalons) {
        for (const customerId of salon.blockedCustomerIds) {
          const key = customerId.toString();
          blockedByCustomer.set(key, [...(blockedByCustomer.get(key) || []), salon._id.toString()]);
        }
      }
      return res.json({
        success: true,
        recipients: recipients.map((recipient) => ({
          ...recipient,
          ownerBlockedSalonIds: blockedByCustomer.get(recipient._id.toString()) || [],
        })),
      });
    }
    return res.json({ success: true, recipients });
  } catch (error) {
    return next(error);
  }
};

const getInbox = async (req, res, next) => {
  try {
    const page = req.query.page === undefined ? 1 : Number(req.query.page);
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      return res.status(400).json({ success: false, message: 'Page must be a positive integer and limit must be between 1 and 50.' });
    }
    const filter = {
      participantIds: req.user._id,
      'messages.0': { $exists: true },
    };
    if (req.user.isActive === false) {
      const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
      filter.participantIds = {
        $all: [req.user._id],
        $in: admins.map((admin) => admin._id),
      };
    }
    const total = await Conversation.countDocuments(filter);
    const pages = Math.max(1, Math.ceil(total / limit));
    let conversations = page > pages
      ? []
      : await Conversation.find(filter)
        .populate('participantIds', getParticipantFields(req.user.role))
        .sort({ lastMessageAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();
    conversations = await addOwnerSalonDetails(
      conversations,
      req.user.role,
      (conversation) => conversation.participantIds.find((participant) => {
        const participantId = participant?._id || participant;
        return participantId?.toString() !== req.user._id.toString() && participant?.role === 'owner'
          ? participantId
          : null;
      })
    );
    const undeliveredConversationIds = conversations
      .filter((conversation) => conversation.messages.some((message) =>
        message.recipientId.toString() === req.user._id.toString() && !message.deliveredAt
      ))
      .map((conversation) => conversation._id);
    if (undeliveredConversationIds.length) {
      await Conversation.updateMany(
        {
          _id: { $in: undeliveredConversationIds },
          participantIds: req.user._id,
          messages: { $elemMatch: { recipientId: req.user._id, deliveredAt: null } },
        },
        { $set: { 'messages.$[message].deliveredAt': new Date() } },
        { arrayFilters: [{ 'message.recipientId': req.user._id, 'message.deliveredAt': null }] }
      );
    }
    return res.json({
      success: true,
      conversations: conversations.map((conversation) => presentConversation(conversation, req.user._id, req.user.role)),
      page,
      pages,
      total,
    });
  } catch (error) {
    return next(error);
  }
};

const getUnreadMessages = async (req, res, next) => {
  try {
    let adminIds;
    if (req.user.isActive === false) {
      const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
      adminIds = admins.map((admin) => admin._id);
    }
    return res.json({ success: true, unreadCount: await getUnreadCount(req.user._id, adminIds) });
  } catch (error) {
    return next(error);
  }
};

const getConversation = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation.' });
    }
    const filter = { _id: req.params.id, participantIds: req.user._id };
    const conversation = await Conversation.findOne(filter);
    if (!conversation) return res.status(404).json({ success: false, message: 'Conversation not found.' });
    const counterpartId = conversation.participantIds.find((participantId) => !participantId.equals(req.user._id));
    const counterpart = await User.findById(counterpartId).select('role isDeleted');
    if (!counterpart || (req.user.isActive === false && counterpart.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'Conversation not found.' });
    }

    const readAt = new Date();
    await Conversation.updateOne(filter, {
      $set: {
        'messages.$[delivered].deliveredAt': readAt,
        'messages.$[read].readAt': readAt,
      },
    }, {
      arrayFilters: [
        { 'delivered.recipientId': req.user._id, 'delivered.deliveredAt': null },
        { 'read.recipientId': req.user._id, 'read.readAt': null },
      ],
    });
    const updated = await Conversation.findOne(filter).populate('participantIds', getParticipantFields(req.user.role)).lean();
    if (!updated) return res.status(404).json({ success: false, message: 'Conversation not found.' });
    if (['admin', 'user'].includes(req.user.role) && counterpart.role === 'owner') {
      const [conversationWithSalonDetails] = await addOwnerSalonDetails(
        [updated],
        req.user.role,
        () => counterpartId
      );
      updated.participantIds = conversationWithSalonDetails.participantIds;
    }
    if (['owner', 'user'].includes(req.user.role) && ['owner', 'user'].includes(counterpart.role)) {
      const ownerId = req.user.role === 'owner' ? req.user._id : counterpartId;
      const customerId = req.user.role === 'user' ? req.user._id : counterpartId;
      const blockingSalons = await Salon.find({ ownerId, blockedCustomerIds: customerId })
        .select('_id')
        .lean();
      const participant = updated.participantIds.find((item) => item._id?.toString() === counterpartId.toString());
      if (participant && req.user.role === 'owner') {
        participant.ownerBlockedSalonIds = blockingSalons.map((salon) => salon._id.toString());
      }
    }
    return res.json({ success: true, conversation: presentConversation(updated, req.user._id, req.user.role) });
  } catch (error) {
    return next(error);
  }
};

const sendConversationMessage = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation.' });
    }
    if (!validMessage(req.body.message)) {
      return res.status(400).json({ success: false, message: 'Write a message of 1 to 2000 characters.' });
    }
    if (!validClientMessageId(req.body.clientMessageId)) {
      return res.status(400).json({ success: false, message: 'Invalid message sync identifier.' });
    }
    const clientCreatedAt = getClientCreatedAt(req.body.clientCreatedAt);
    if (!clientCreatedAt) {
      return res.status(400).json({ success: false, message: 'Invalid message timestamp.' });
    }
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      participantIds: req.user._id,
    });
    if (!conversation) return res.status(404).json({ success: false, message: 'Conversation not found.' });
    const existingMessage = req.body.clientMessageId
      ? conversation.messages.find((item) =>
        item.clientMessageId === req.body.clientMessageId && item.senderId.equals(req.user._id)
      )
      : null;
    if (existingMessage) {
      const recipientId = conversation.participantIds.find((id) => !id.equals(req.user._id));
      await updateLatestMessageMetadata(conversation._id, existingMessage);
      return res.status(201).json({
        success: true,
        message: 'Message sent.',
        sentMessage: presentSentMessage(existingMessage, req.user._id, recipientId),
      });
    }
    const hasReplyReference = req.body.replyToMessageId !== undefined &&
      req.body.replyToMessageId !== null &&
      req.body.replyToMessageId !== '';
    if (hasReplyReference && (
      typeof req.body.replyToMessageId !== 'string' ||
      !mongoose.isValidObjectId(req.body.replyToMessageId)
    )) {
      return res.status(400).json({ success: false, message: 'Choose a valid message to reply to.' });
    }
    const replyToMessage = hasReplyReference
      ? conversation.messages.find((item) => item._id.toString() === req.body.replyToMessageId.toLowerCase())
      : null;
    if (hasReplyReference && !replyToMessage) {
      return res.status(400).json({ success: false, message: 'That message is no longer available to reply to.' });
    }
    const recipientId = conversation.participantIds.find((id) => !id.equals(req.user._id));
    const recipient = await User.findById(recipientId).select('_id isActive isDeleted role');
    if (!recipient || (recipient.isDeleted && req.user.role !== 'admin')) return res.status(404).json({ success: false, message: 'The other account is unavailable.' });
    if ((req.user.isActive === false && recipient.role !== 'admin') ||
      (!recipient.isActive && req.user.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'The other account is unavailable.' });
    }
    const allowedRoles = req.user.role === 'admin'
      ? ['user', 'owner']
      : req.user.role === 'user'
        ? ['owner', 'admin']
        : req.user.role === 'owner'
          ? ['user', 'admin']
          : [];
    if (!allowedRoles.includes(recipient.role)) {
      return res.status(403).json({ success: false, message: 'You cannot message this account.' });
    }
    const { message, created } = await appendMessage(
      conversation,
      req.user._id,
      recipient._id,
      req.body.message,
      replyToMessage,
      req.body.clientMessageId || '',
      clientCreatedAt
    );
    if (created) {
      notifyMessageRecipient(
        recipient._id,
        req.user.name,
        conversation._id,
        message._id,
        message.text
      );
    }
    return res.status(201).json({
      success: true,
      message: 'Message sent.',
      sentMessage: presentSentMessage(message, req.user._id, recipient._id),
    });
  } catch (error) {
    return next(error);
  }
};

const editConversationMessage = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.messageId)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation or message.' });
    }
    if (!validMessage(req.body.message)) {
      return res.status(400).json({ success: false, message: 'Write a message of 1 to 2000 characters.' });
    }

    const now = Date.now();
    const conversationId = new mongoose.Types.ObjectId(req.params.id);
    const messageId = new mongoose.Types.ObjectId(req.params.messageId);
    const conversation = await Conversation.findOne({
      _id: conversationId,
      participantIds: req.user._id,
    });
    if (!conversation) return res.status(404).json({ success: false, message: 'Message not found.' });
    const message = conversation.messages.find((item) => item._id.equals(messageId));
    if (!message) return res.status(404).json({ success: false, message: 'Message not found.' });
    if (!message.senderId.equals(req.user._id)) {
      return res.status(403).json({ success: false, message: 'You can only edit messages you sent.' });
    }

    const createdAt = new Date(message.createdAt).getTime();
    if (!Number.isFinite(createdAt) || createdAt > now || now - createdAt > MESSAGE_EDIT_WINDOW_MS) {
      return res.status(403).json({ success: false, message: 'Messages can only be edited within five minutes of sending.' });
    }

    const counterpartId = conversation.participantIds.find((participantId) => !participantId.equals(req.user._id));
    const counterpart = await User.findById(counterpartId).select('role isDeleted');
    if (!counterpart || (req.user.isActive === false && counterpart.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    if (counterpart.isDeleted && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Chat actions are disabled because the other account was deleted.' });
    }

    const editedAt = new Date(now);
    const result = await Conversation.updateOne(
      {
        _id: conversationId,
        participantIds: req.user._id,
        messages: {
          $elemMatch: {
            _id: messageId,
            senderId: req.user._id,
            createdAt: { $gte: new Date(now - MESSAGE_EDIT_WINDOW_MS), $lte: new Date(now) },
          },
        },
      },
      {
        $set: {
          'messages.$.text': req.body.message.trim(),
          'messages.$.editedAt': editedAt,
        },
      }
    );
    if (!result.matchedCount) {
      return res.status(403).json({ success: false, message: 'Messages can only be edited within five minutes of sending.' });
    }
    const latestMessage = [...conversation.messages].sort((first, second) =>
      new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime() ||
      first._id.toString().localeCompare(second._id.toString())
    ).at(-1);
    if (latestMessage?._id.equals(messageId)) {
      await Conversation.updateOne(
        {
          _id: conversationId,
          lastMessageAt: message.createdAt,
          lastMessageSenderId: req.user._id,
          lastMessage: message.text,
        },
        { $set: { lastMessage: req.body.message.trim() } }
      );
    }

    return res.json({
      success: true,
      editedMessage: {
        id: message._id.toString(),
        text: req.body.message.trim(),
        createdAt: message.createdAt,
        editedAt,
      },
    });
  } catch (error) {
    return next(error);
  }
};

const setConversationMessagePin = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.messageId)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation or message.' });
    }
    if (typeof req.body.pinned !== 'boolean') {
      return res.status(400).json({ success: false, message: 'Choose whether to pin or unpin this message.' });
    }
    const requestedDuration = req.body.duration === undefined ? '24h' : req.body.duration;
    if (req.body.pinned && !Object.prototype.hasOwnProperty.call(MESSAGE_PIN_DURATIONS, requestedDuration)) {
      return res.status(400).json({ success: false, message: 'Choose a valid pin duration.' });
    }

    const conversationId = new mongoose.Types.ObjectId(req.params.id);
    const messageId = new mongoose.Types.ObjectId(req.params.messageId);
    const conversation = await Conversation.findOne({
      _id: conversationId,
      participantIds: req.user._id,
    });
    if (!conversation) return res.status(404).json({ success: false, message: 'Message not found.' });
    const message = conversation.messages.find((item) => item._id.equals(messageId));
    if (!message) return res.status(404).json({ success: false, message: 'Message not found.' });

    const counterpartId = conversation.participantIds.find((participantId) => !participantId.equals(req.user._id));
    const counterpart = await User.findById(counterpartId).select('role isDeleted');
    if (!counterpart || (req.user.isActive === false && counterpart.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    if (counterpart.isDeleted && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Chat actions are disabled because the other account was deleted.' });
    }

    const pinnedAt = req.body.pinned ? new Date() : null;
    const pinnedBy = req.body.pinned ? req.user._id : null;
    const pinnedDuration = req.body.pinned ? requestedDuration : null;
    const pinnedExpiresAt = req.body.pinned && pinnedDuration !== 'always'
      ? new Date(pinnedAt.getTime() + MESSAGE_PIN_DURATIONS[pinnedDuration])
      : null;
    const result = await Conversation.updateOne(
      {
        _id: conversationId,
        participantIds: req.user._id,
        messages: { $elemMatch: { _id: messageId } },
      },
      {
        $set: {
          'messages.$[targetMessage].pinnedAt': pinnedAt,
          'messages.$[targetMessage].pinnedBy': pinnedBy,
          'messages.$[targetMessage].pinnedExpiresAt': pinnedExpiresAt,
          'messages.$[targetMessage].pinnedDuration': pinnedDuration,
        },
      },
      { arrayFilters: [{ 'targetMessage._id': messageId }] }
    );
    if (!result.matchedCount) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    if (!result.modifiedCount) {
      return res.status(409).json({ success: false, message: 'The message pin could not be updated. Refresh the conversation and try again.' });
    }
    return res.json({
      success: true,
      pinnedMessage: {
        id: messageId.toString(),
        pinnedAt,
        pinnedBy: pinnedBy?.toString() || null,
        pinnedExpiresAt,
        pinnedDuration,
      },
    });
  } catch (error) {
    return next(error);
  }
};

const deleteConversationMessage = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.messageId)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation or message.' });
    }

    const conversationId = new mongoose.Types.ObjectId(req.params.id);
    const messageId = new mongoose.Types.ObjectId(req.params.messageId);
    const conversation = await Conversation.findOne({
      _id: conversationId,
      participantIds: req.user._id,
    });
    if (!conversation) return res.status(404).json({ success: false, message: 'Message not found.' });
    const message = conversation.messages.find((item) => item._id.equals(messageId));
    if (!message) return res.status(404).json({ success: false, message: 'Message not found.' });
    if (!message.senderId.equals(req.user._id) && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'You can only delete messages you sent.' });
    }
    const counterpartId = conversation.participantIds.find((participantId) => !participantId.equals(req.user._id));
    const counterpart = await User.findById(counterpartId).select('role isDeleted');
    if (!counterpart || (req.user.isActive === false && counterpart.role !== 'admin')) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    if (counterpart.isDeleted && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Chat actions are disabled because the other account was deleted.' });
    }

    const result = await Conversation.updateOne(
      {
        _id: conversationId,
        participantIds: req.user._id,
        messages: {
          $elemMatch: {
            _id: messageId,
            ...(req.user.role === 'admin' ? {} : { senderId: req.user._id }),
          },
        },
      },
      [
        {
          $set: {
            messages: {
              $filter: {
                input: '$messages',
                as: 'message',
                cond: { $ne: ['$$message._id', messageId] },
              },
            },
          },
        },
        {
          $set: {
            messages: {
              $map: {
                input: '$messages',
                as: 'message',
                in: {
                  $cond: [
                    { $eq: ['$$message.replyTo.messageId', messageId] },
                    { $mergeObjects: ['$$message', { replyTo: null }] },
                    '$$message',
                  ],
                },
              },
            },
          },
        },
        {
          $set: {
            lastMessage: {
              $ifNull: [
                { $let: { vars: { latest: { $arrayElemAt: ['$messages', -1] } }, in: '$$latest.text' } },
                '',
              ],
            },
            lastMessageAt: {
              $let: {
                vars: { latest: { $arrayElemAt: ['$messages', -1] } },
                in: { $ifNull: ['$$latest.createdAt', null] },
              },
            },
            lastMessageSenderId: {
              $let: {
                vars: { latest: { $arrayElemAt: ['$messages', -1] } },
                in: { $ifNull: ['$$latest.senderId', null] },
              },
            },
          },
        },
      ]
    );

    if (!result.matchedCount) {
      return res.status(404).json({ success: false, message: 'Message not found.' });
    }
    return res.json({ success: true, message: 'Message deleted.' });
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  messageSalonOwner,
  messageBookingCustomer,
  startAdminConversation,
  startConversation,
  getInbox,
  getUnreadMessages,
  getConversation,
  sendConversationMessage,
  editConversationMessage,
  setConversationMessagePin,
  deleteConversationMessage,
  listRecipients,
};
