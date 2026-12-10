require('dotenv').config();

const app = require('./app');
const { connectDB } = require('./config/db');
const { expirePendingPayments } = require('./controllers/bookingController');
const ensureAdmin = require('./utils/ensureAdmin');
const { sendQueueTurnNotifications } = require('./utils/queueTurnNotifications');
const { sendDueAnnouncementNotifications } = require('./utils/announcementNotifications');
const { isConfigured } = require('./utils/webPush');

const start = async () => {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be set to a random value of at least 32 characters.');
  }
  if (!process.env.OTP_SECRET || process.env.OTP_SECRET.length < 32) {
    throw new Error('OTP_SECRET must be set to a random value of at least 32 characters.');
  }

  await connectDB();
  await ensureAdmin();
  if (!isConfigured()) {
    console.warn('Device notifications are disabled. Configure PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY, and PUSH_VAPID_SUBJECT.');
  }
  const port = Number(process.env.PORT) || 5000;
  const paymentCleanup = setInterval(() => {
    expirePendingPayments().catch((error) => console.error('Payment cleanup failed:', error.message));
  }, 60_000);
  paymentCleanup.unref();
  let turnNotificationCheckRunning = false;
  const checkQueueTurnNotifications = async () => {
    if (turnNotificationCheckRunning) return;
    turnNotificationCheckRunning = true;
    try {
      await sendQueueTurnNotifications();
    } catch (error) {
      console.error('Queue notification check failed:', error.message);
    } finally {
      turnNotificationCheckRunning = false;
    }
  };
  const turnNotificationJob = setInterval(() => {
    checkQueueTurnNotifications();
  }, 60_000);
  turnNotificationJob.unref();
  checkQueueTurnNotifications();
  let announcementNotificationCheckRunning = false;
  const checkAnnouncementNotifications = async () => {
    if (announcementNotificationCheckRunning) return;
    announcementNotificationCheckRunning = true;
    try {
      await sendDueAnnouncementNotifications();
    } catch (error) {
      console.error('Announcement notification check failed:', error.message);
    } finally {
      announcementNotificationCheckRunning = false;
    }
  };
  const announcementNotificationJob = setInterval(checkAnnouncementNotifications, 15_000);
  announcementNotificationJob.unref();
  checkAnnouncementNotifications();
  app.listen(port, () => {
    console.log(`Salon booking API listening on port ${port}`);
  });
};

start().catch((error) => {
  console.error('Unable to start the API:', error.message);
  process.exitCode = 1;
});
