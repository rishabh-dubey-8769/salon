const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/user');

const isAllowedBlockedRequest = (req) => {
  if (req.method === 'POST' && ['/api/auth/login', '/api/auth/logout'].includes(req.path)) return true;
  if (req.method === 'GET' && req.path === '/api/auth/me') return true;
  if (req.method === 'GET' && ['/api/messages', '/api/messages/unread-count'].includes(req.path)) return true;
  if (req.method === 'GET' && ['/api/notifications', '/api/notifications/unread-count'].includes(req.path)) return true;
  if (req.method === 'PATCH' && (
    req.path === '/api/notifications/read-all' ||
    /^\/api\/notifications\/[a-f\d]{24}\/read$/i.test(req.path)
  )) return true;
  if (req.method === 'POST' && req.path === '/api/messages/admin') return true;
  return /^\/api\/messages\/[a-f\d]{24}$/i.test(req.path) && ['GET', 'POST'].includes(req.method);
};

const restrictBlockedAccounts = async (req, res, next) => {
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith('Bearer ')
    ? authorization.slice(7)
    : req.cookies.token;
  if (!token) return next();

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (!mongoose.isValidObjectId(payload.sub)) return next();
    const user = await User.findById(payload.sub);
    if (!user) return next();
    if (user.isDeleted) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_DELETED',
        message: 'This account has been permanently deleted.',
      });
    }
    if (user.isActive && !user.isDeleted) {
      req.user = user;
      return next();
    }
    if (!isAllowedBlockedRequest(req)) {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_RESTRICTED',
        message: 'Your account is restricted. You may only contact the administrator or sign out.',
      });
    }
    req.user = user;
    return next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') return next();
    return next(error);
  }
};

const protect = async (req, res, next) => {
  if (req.user?.isDeleted) {
    return res.status(401).json({ success: false, code: 'ACCOUNT_DELETED', message: 'This account has been permanently deleted.' });
  }
  if (req.user) return next();
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith('Bearer ')
    ? authorization.slice(7)
    : req.cookies.token;

  if (!token) return res.status(401).json({ success: false, message: 'Sign in to continue.' });

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user || !user.isActive || user.isDeleted) {
      return res.status(401).json({ success: false, message: 'Session is no longer valid.' });
    }
    req.user = user;
    return next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ success: false, message: 'Your session has expired. Sign in again.' });
    }
    return next(error);
  }
};

const optionalProtect = async (req, _res, next) => {
  if (req.user) return next();
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith('Bearer ')
    ? authorization.slice(7)
    : req.cookies.token;
  if (!token) return next();

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (user?.isActive && !user.isDeleted) req.user = user;
    return next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') return next();
    return next(error);
  }
};

const requireRole = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({ success: false, message: 'You do not have permission to perform this action.' });
  }
  return next();
};

module.exports = { protect, optionalProtect, requireRole, restrictBlockedAccounts };
