const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Student = require('../models/Student');
const Supervisor = require('../models/Supervisor');
require('dotenv').config();

const isProd = process.env.NODE_ENV === 'production';

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('FATAL: JWT_SECRET environment variable is missing in production mode.');
    }
    return 'test_isolated_jwt_secret_98765';
  }
  return secret;
}

function getAdminSecret() {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      return null;
    }
    return 'test_isolated_admin_secret_43210';
  }
  return secret;
}

const normalizeTokenRole = (role) => {
  if (typeof role !== 'string') return null;
  const normalized = role.toLowerCase().trim();
  if (normalized === 'student') return 'student';
  if (normalized === 'supervisor' || normalized === 'admin' || normalized === 'manager') return normalized;
  return null;
};

async function checkTokenStatus(decoded, role) {
  const uid = decoded?.studentId || decoded?.supervisorId;
  // In production, fail closed with 503 when DB is disconnected so revoked/blocked tokens
  // cannot bypass checks — without logging out active users via 401.
  if (mongoose.connection.readyState !== 1) {
    if (process.env.NODE_ENV === 'production') {
      return { ok: false, status: 503, error: 'Service temporarily unavailable. Please retry.' };
    }
    return { ok: true };
  }
  if (!uid || !mongoose.Types.ObjectId.isValid(uid)) {
    if (process.env.NODE_ENV === 'production') {
      return { ok: false, status: 401, error: 'Invalid token. Please login again.' };
    }
    return { ok: true };
  }
  try {
    const Model = role === 'student' ? Student : Supervisor;
    const userDoc = await Model.findById(uid).select('tokenVersion role status').lean();
    if (!userDoc) {
      return { ok: false, status: 401, error: 'Session revoked. Please login again.' };
    }
    if (userDoc.status && userDoc.status !== 'active') {
      return { ok: false, status: 403, error: 'Account is inactive or suspended.' };
    }
    const currentTv = typeof userDoc.tokenVersion === 'number' ? userDoc.tokenVersion : 0;
    const tokenTv = typeof decoded.tv === 'number' ? decoded.tv : 0;
    if (tokenTv !== currentTv) {
      return { ok: false, status: 401, error: 'Session revoked. Please login again.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 503, error: 'Service temporarily unavailable. Please retry.' };
  }
}

async function isTokenVersionValid(decoded, role) {
  const result = await checkTokenStatus(decoded, role);
  return Boolean(result && result.ok);
}

// Middleware to verify student JWT token
const verifyToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  // Support ONLY Authorization: Bearer <token>. Query-string tokens strictly rejected.
  const token = (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer '))
    ? authHeader.slice(7).trim()
    : null;

  if (!token) {
    return res.status(401).json({ error: 'Access denied. No token provided.' });
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    const role = normalizeTokenRole(decoded.role);
    if (!role) {
      return res.status(401).json({ error: 'Invalid token role. Please login again.' });
    }
    const check = await checkTokenStatus(decoded, role);
    if (!check.ok) {
      return res.status(check.status || 401).json({ error: check.error || 'Session revoked. Please login again.' });
    }
    req.userId = decoded.studentId;
    req.userRoll = decoded.rollNumber;
    req.userRole = role;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'JWT expired. Please login again.' });
    }
    return res.status(401).json({ error: 'Invalid token. Please login again.' });
  }
};

// Middleware to verify admin/supervisor access
const verifyAdmin = async (req, res, next) => {
  // Option 1: Admin API Key verification for system / authorized server workflows
  const adminKey = req.headers['x-admin-key'] || req.headers['x-admin-secret'];
  const expectedSecret = getAdminSecret();
  if (adminKey && expectedSecret && adminKey === expectedSecret) {
    req.userId = 'admin_system';
    req.userRoll = 'ADMIN_SYSTEM';
    req.userName = 'System Administrator';
    req.userRole = 'admin';
    return next();
  }

  // Option 2: Bearer JWT verification
  const authHeader = req.headers['authorization'];
  // Support ONLY Authorization: Bearer <token>. Query-string tokens strictly rejected.
  const token = (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer '))
    ? authHeader.slice(7).trim()
    : null;

  if (!token) {
    return res.status(401).json({ error: 'Access denied. No token provided.' });
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] });
    const normRole = normalizeTokenRole(decoded.role);
    if (normRole === 'admin' || normRole === 'supervisor' || normRole === 'manager') {
      const check = await checkTokenStatus(decoded, normRole);
      if (!check.ok) {
        return res.status(check.status || 401).json({ error: check.error || 'Session revoked. Please login again.' });
      }
      req.userId = decoded.studentId || 0;
      req.userRoll = decoded.rollNumber || 'SUPERVISOR';
      req.userName = decoded.name || 'Supervisor';
      req.userRole = normRole;
      next();
    } else {
      return res.status(403).json({ error: 'Access denied. Supervisor privileges required.' });
    }
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'JWT expired. Please login again.' });
    }
    return res.status(401).json({ error: 'Invalid token. Please login again.' });
  }
};

module.exports = {
  verifyToken,
  verifyAdmin,
  checkTokenStatus,
  isTokenVersionValid,
  getJwtSecret,
  getAdminSecret
};
