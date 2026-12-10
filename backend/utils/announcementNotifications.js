const Announcement = require('../models/announcement');
const Notification = require('../models/notification');
const User = require('../models/user');

const ANNOUNCEMENT_NOTIFICATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const audienceRoles = {
  customers: ['user'],
  salon_owners: ['owner'],
  both: ['user', 'owner'],
};

const notifyAnnouncementRecipients = async (announcement, now = new Date()) => {
  if (!announcement || new Date(announcement.startsAt) > now || new Date(announcement.expiresAt) <= now) return;
  const roles = audienceRoles[announcement.audience];
  if (!roles) throw new Error('Announcement has an unsupported audience.');

  const recipients = await User.find({ role: { $in: roles } }).select('_id').lean();
  const expiresAt = new Date(now.getTime() + ANNOUNCEMENT_NOTIFICATION_RETENTION_MS);
  for (let offset = 0; offset < recipients.length; offset += 100) {
    await Promise.all(recipients.slice(offset, offset + 100).map(async ({ _id: userId }) => {
      try {
        await Notification.updateOne(
          { userId, announcementId: announcement._id },
          {
            $setOnInsert: {
              userId,
              announcementId: announcement._id,
              type: 'admin_announcement',
              title: 'Important message from SalonFlow admin',
              message: announcement.message,
              expiresAt,
            },
          },
          { upsert: true, runValidators: true }
        );
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }));
  }
};

const sendDueAnnouncementNotifications = async (now = new Date()) => {
  const announcements = await Announcement.find({
    startsAt: { $lte: now },
    expiresAt: { $gt: now },
  }).sort({ startsAt: 1, _id: 1 }).lean();
  for (const announcement of announcements) {
    await notifyAnnouncementRecipients(announcement, now);
  }
};

module.exports = { notifyAnnouncementRecipients, sendDueAnnouncementNotifications };
