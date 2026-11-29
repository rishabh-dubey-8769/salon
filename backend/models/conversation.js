const mongoose = require('mongoose');

const replyReferenceSchema = new mongoose.Schema(
  {
    messageId: { type: mongoose.Schema.Types.ObjectId, required: true },
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, maxlength: 2000 },
    createdAt: { type: Date, required: true },
  },
  { _id: false, versionKey: false }
);

const messageSchema = new mongoose.Schema(
  {
    senderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recipientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    clientMessageId: { type: String, maxlength: 80 },
    replyTo: { type: replyReferenceSchema, default: null },
    createdAt: { type: Date, required: true, default: Date.now },
    editedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    pinnedAt: { type: Date, default: null },
    pinnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    pinnedExpiresAt: { type: Date, default: null },
    pinnedDuration: { type: String, enum: ['1h', '24h', '7d', 'always'], default: null },
  },
  { versionKey: false }
);

const conversationSchema = new mongoose.Schema(
  {
    participantIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }],
      validate: (participants) => participants.length === 2,
    },
    participantKey: { type: String, required: true, unique: true },
    messages: { type: [messageSchema], default: [] },
    lastMessage: { type: String, maxlength: 2000 },
    lastMessageAt: { type: Date, index: true },
    lastMessageSenderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true, versionKey: false }
);

conversationSchema.index({ participantIds: 1, lastMessageAt: -1 });

module.exports = mongoose.models?.Conversation || mongoose.model('Conversation', conversationSchema);
