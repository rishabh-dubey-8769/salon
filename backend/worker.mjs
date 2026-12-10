import { createServer } from 'node:http';
import { httpServerHandler } from 'cloudflare:node';
import app from './app.js';
import db from './config/db.js';
import bookingController from './controllers/bookingController.js';
import ensureAdmin from './utils/ensureAdmin.js';
import queueTurnNotifications from './utils/queueTurnNotifications.js';
import announcementNotifications from './utils/announcementNotifications.js';
import webPush from './utils/webPush.js';

let initializationPromise;

const initialize = () => {
  if (!initializationPromise) {
    initializationPromise = (async () => {
      if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
        throw new Error('JWT_SECRET must be set to a random value of at least 32 characters.');
      }
      if (!process.env.OTP_SECRET || process.env.OTP_SECRET.length < 32) {
        throw new Error('OTP_SECRET must be set to a random value of at least 32 characters.');
      }

      await db.connectDB();
      await ensureAdmin();
      if (!webPush.isConfigured()) {
        console.warn('Device notifications are disabled. Configure the PUSH_VAPID_* variables.');
      }
    })().catch((error) => {
      initializationPromise = undefined;
      throw error;
    });
  }
  return initializationPromise;
};

const workerApp = (request, response) => {
  const clientIp = request.headers['cf-connecting-ip'];
  if (typeof clientIp === 'string') {
    request.headers['x-forwarded-for'] = clientIp;
  }
  app(request, response);
};

const server = createServer(workerApp);
server.listen(8080);
const handleRequest = httpServerHandler({ port: 8080 });

const runScheduledJobs = async () => {
  await initialize();
  await bookingController.expirePendingPayments();
  await queueTurnNotifications.sendQueueTurnNotifications();
  await announcementNotifications.sendDueAnnouncementNotifications();
};

export default {
  async fetch(request, env, context) {
    try {
      await initialize();
    } catch (error) {
      console.error('Worker API initialization failed:', error);
      return Response.json(
        { success: false, message: 'The API is temporarily unavailable.' },
        { status: 503 }
      );
    }
    return handleRequest.fetch(request, env, context);
  },

  scheduled(controller, env, context) {
    context.waitUntil(
      runScheduledJobs().catch((error) => {
        console.error('Scheduled API job failed:', error);
        throw error;
      })
    );
  },
};
