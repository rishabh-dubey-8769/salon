const mongoose = require('mongoose');
const { generateAccountUid } = require('../utils/accountUid');

const adminBroadcastHistoryEntrySchema = new mongoose.Schema(
  {
    audience: { type: String, enum: ['customers', 'salon_owners', 'both'], required: true },
    message: { type: String, required: true, trim: true, maxlength: 2000 },
    sentAt: { type: Date, required: true, default: Date.now },
    recipientCount: { type: Number, required: true, min: 0 },
    customerCount: { type: Number, min: 0 },
    salonOwnerCount: { type: Number, min: 0 },
  },
  { versionKey: false }
);

const deletedAccountSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    email: { type: String, maxlength: 254 },
    uid: { type: String, maxlength: 32 },
    role: { type: String, enum: ['user', 'owner'], required: true },
    createdAt: { type: Date },
    deletedAt: { type: Date, required: true },
  },
  { _id: false, versionKey: false }
);

const userSchema = new mongoose.Schema(
  {
    uid: { type: String, unique: true, sparse: true, immutable: true, match: /^[ACS]\d{24}$/ },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, trim: true, lowercase: true, unique: true, sparse: true },
    phone: { type: String, trim: true, unique: true, sparse: true },
    contactPhone: { type: String, trim: true, maxlength: 16 },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['user', 'owner', 'admin'], default: 'user' },
    gender: { type: String, trim: true, maxlength: 30 },
    dateOfBirth: { type: Date },
    profileImage: { type: String, maxlength: 1200000 },
    location: {
      label: { type: String, trim: true, maxlength: 160 },
      lat: { type: Number, min: -90, max: 90 },
      lng: { type: Number, min: -180, max: 180 },
      pinCode: { type: String, trim: true, maxlength: 20 },
    },
    activeBookingCount: { type: Number, min: 0, default: 0, select: false },
    walletCredits: { type: Number, min: 0, default: 0 },
    adminBroadcastHistory: { type: [adminBroadcastHistoryEntrySchema], default: [], select: false },
    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date },
    deletedAccountSnapshot: { type: deletedAccountSnapshotSchema, select: false },
  },
  { timestamps: true, versionKey: false }
);

userSchema.pre('validate', function assignAccountUid() {
  if (this.isNew && ['user', 'owner', 'admin'].includes(this.role) && !this.uid) {
    this.uid = generateAccountUid(this.role);
  }
});

userSchema.set('toJSON', {
  transform(_doc, value) {
    value.id = value._id.toString();
    delete value._id;
    delete value.passwordHash;
    delete value.uid;
    delete value.deletedAccountSnapshot;
    return value;
  },
});

module.exports = mongoose.models?.User || mongoose.model('User', userSchema);
