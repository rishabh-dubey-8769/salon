const express = require('express');
const {
  getNotifications,
  setNotificationStar,
  getNotificationPosition,
  markNotificationRead,
  markAllNotificationsRead,
  getUnreadNotificationCount,
} = require('../controllers/notificationController');
const { protect } = require('../middleware/authMiddleware');

const router = express.Router();

router.use(protect);
router.get('/unread-count', getUnreadNotificationCount);
router.get('/', getNotifications);
router.get('/:id/position', getNotificationPosition);
router.patch('/read-all', markAllNotificationsRead);
router.patch('/:id/star', setNotificationStar);
router.patch('/:id/read', markNotificationRead);

module.exports = router;
