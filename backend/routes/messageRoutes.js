const express = require('express');
const rateLimit = require('express-rate-limit');
const {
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
} = require('../controllers/messageController');
const { protect, requireRole } = require('../middleware/authMiddleware');

const router = express.Router();
const messageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});
const recipientSearchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

router.use(protect);
router.get('/unread-count', getUnreadMessages);
router.get('/recipients', recipientSearchLimiter, listRecipients);
router.get('/', getInbox);
router.post('/admin', requireRole('user', 'owner'), messageLimiter, startAdminConversation);
router.post('/start', messageLimiter, startConversation);
router.get('/:id', getConversation);
router.patch('/:id/:messageId', messageLimiter, editConversationMessage);
router.patch('/:id/:messageId/pin', messageLimiter, setConversationMessagePin);
router.delete('/:id/:messageId', messageLimiter, deleteConversationMessage);
router.post('/:id', messageLimiter, sendConversationMessage);

module.exports = router;
