const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const mongoose = require('mongoose');
const { sanitizeInput } = require('../middleware/sanitize');

router.use(sanitizeInput);

const { getMongoError } = require('../config/mongodb');
const { getIndiaDateString, getIndiaTimeString } = require('../utils/dateUtils');
const readCache = require('../utils/readCache');
const { dispatchSMS, normalizeIndianPhoneNumber, formatDateDisplay } = require('../services/smsService');
const { getEmailProviderStatus } = require('../services/emailOtpService');

const Student = require('../models/Student');
const Supervisor = require('../models/Supervisor');
const Reservation = require('../models/Reservation');
const Attendance = require('../models/Attendance');

const authController = require('../controllers/authController');
const reservationController = require('../controllers/reservationController');
const reservationDeviceController = require('../controllers/reservationDeviceController');
const attendanceController = require('../controllers/attendanceController');
const analyticsController = require('../controllers/analyticsController');
const reportController = require('../controllers/reportController');
const notificationController = require('../controllers/notificationController');
const menuController = require('../controllers/menuController');
const feedbackController = require('../controllers/feedbackController');
const ratingsController = require('../controllers/ratingsController');
const mealSettingsController = require('../controllers/mealSettingsController');
const nfcController = require('../controllers/nfcController');

const { verifyToken, verifyAdmin } = require('../middleware/auth');
const { isValidEmail, isValidPassword, validateIndianMobile } = require('../utils/validationUtils');
const rateLimiter = require('../middleware/rateLimiter');

// --- API HEALTH CHECK ROUTES ---
router.get('/', (req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  const errorReason = getMongoError();

  if (isConnected) {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'connected'
    });
  } else {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'disconnected',
      reason: errorReason || 'MongoDB Atlas connection in progress or unreachable'
    });
  }
});

router.get('/health', (req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  const errorReason = getMongoError();

  if (isConnected) {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'connected'
    });
  } else {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'disconnected',
      reason: errorReason || 'MongoDB Atlas connection in progress or unreachable'
    });
  }
});

router.get('/database/health', async (req, res) => {
  const state = mongoose.connection.readyState;
  const errorReason = getMongoError();

  if (state === 1) {
    return res.status(200).json({
      database: 'connected',
      databaseType: 'MongoDB Atlas',
      status: 'healthy'
    });
  } else {
    return res.status(200).json({
      database: 'unreachable',
      status: 'degraded',
      message: errorReason || 'MongoDB Atlas connection not active'
    });
  }
});

// Express validation error handler middleware
const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }
  next();
};

const studentRegisterValidation = [
  body('name').trim().notEmpty().withMessage('Name is required'),
  body('roll_number').trim().notEmpty().withMessage('Roll Number is required'),
  body('department').trim().notEmpty().withMessage('Department is required'),
  body('email').custom(isValidEmail).withMessage('Enter a valid email address.'),
  body('mobile_number').custom((val, { req }) => validateIndianMobile(val || req.body.phone).isValid).withMessage('Enter a valid 10-digit mobile number.'),
  body('password').custom(isValidPassword).withMessage('Password must contain at least 8 characters.'),
  validate
];

const supervisorRegisterValidation = [
  body('name').trim().notEmpty().withMessage('Name is required'),
  body('employee_id').custom((val, { req }) => Boolean((val || req.body.roll_number || '').trim())).withMessage('Employee ID is required'),
  body('email').custom(isValidEmail).withMessage('Enter a valid email address.'),
  body('mobile_number').custom((val, { req }) => validateIndianMobile(val || req.body.phone).isValid).withMessage('Enter a valid 10-digit mobile number.'),
  body('password').custom(isValidPassword).withMessage('Password must contain at least 8 characters.'),
  validate
];

// --- AUTHENTICATION MODULE ---
// Hostel-safe ceilings so 800+ students sharing one NAT Wi-Fi IP do not hit 429
router.post('/student/register', rateLimiter(1000, 15 * 60 * 1000), studentRegisterValidation, authController.studentRegister);
router.post('/student/login', rateLimiter(1000, 15 * 60 * 1000), authController.studentLogin);
router.post('/supervisor/register', rateLimiter.strictPasscodeRateLimiter, rateLimiter(1000, 15 * 60 * 1000), supervisorRegisterValidation, authController.supervisorRegister);
router.post('/supervisor/login', rateLimiter(1000, 15 * 60 * 1000), authController.supervisorLogin);
router.post('/auth/verify-supervisor-code', rateLimiter.strictPasscodeRateLimiter, authController.verifySupervisorCode);
router.post('/verify-supervisor-code', rateLimiter.strictPasscodeRateLimiter, authController.verifySupervisorCode);

// Auth Aliases for client compatibility
const handleUnifiedRegister = (req, res, next) => {
  const role = typeof req.body.role === 'string' ? req.body.role.trim().toLowerCase() : '';

  // 1. Explicitly reject any client attempting role escalation to admin
  if (role === 'admin') {
    return res.status(403).json({ error: 'Direct Admin registration is prohibited.', field: 'role' });
  }

  // 2. Validate payload role and identifier coherence
  const hasRoll = Boolean(req.body.roll_number && String(req.body.roll_number).trim());
  const hasEmp = Boolean(req.body.employee_id && String(req.body.employee_id).trim());

  if (role === 'student' && hasEmp && !hasRoll) {
    return res.status(400).json({ error: 'Invalid payload: Student registration cannot supply employee_id.' });
  }
  if (role === 'supervisor' && hasRoll && !hasEmp) {
    return res.status(400).json({ error: 'Invalid payload: Supervisor registration cannot supply roll_number.' });
  }
  if (hasRoll && hasEmp && role !== 'supervisor') {
    return res.status(400).json({ error: 'Ambiguous registration payload containing both roll_number and employee_id.' });
  }

  // 3. Deterministic routing:
  if (role === 'supervisor' || (!hasRoll && hasEmp)) {
    return authController.supervisorRegister(req, res, next);
  }

  if (role === 'student' || (hasRoll && !hasEmp)) {
    return authController.studentRegister(req, res, next);
  }

  return res.status(400).json({ error: 'Invalid registration request: Must specify valid role (student or supervisor).' });
};
router.post('/register', rateLimiter.strictPasscodeRateLimiter, rateLimiter(1000, 15 * 60 * 1000), handleUnifiedRegister);
router.post('/auth/register', rateLimiter.strictPasscodeRateLimiter, rateLimiter(1000, 15 * 60 * 1000), handleUnifiedRegister);
router.post('/login', rateLimiter(1000, 15 * 60 * 1000), authController.studentLogin);
router.get('/me', verifyToken, authController.getMe);

// --- PASSWORD MANAGEMENT MODULE ---
router.post('/auth/change-password', rateLimiter(1000, 15 * 60 * 1000), (req, res, next) => {
  if (req.headers.authorization) {
    return verifyToken(req, res, () => authController.changePassword(req, res));
  }
  return authController.changePassword(req, res);
});
router.post('/change-password', rateLimiter(1000, 15 * 60 * 1000), (req, res, next) => {
  if (req.headers.authorization) {
    return verifyToken(req, res, () => authController.changePassword(req, res));
  }
  return authController.changePassword(req, res);
});
router.post('/auth/forgot-password', rateLimiter(1000, 15 * 60 * 1000), authController.forgotPassword);
router.post('/forgot-password', rateLimiter(1000, 15 * 60 * 1000), authController.forgotPassword);
router.post('/auth/verify-reset-otp', rateLimiter(20, 15 * 60 * 1000), authController.verifyResetOtp);
router.post('/auth/reset-password', rateLimiter(1000, 15 * 60 * 1000), authController.resetPassword);
router.post('/auth/logout', verifyToken, authController.logoutUser);
router.post('/reset-password', rateLimiter(1000, 15 * 60 * 1000), authController.resetPassword);

router.get('/reservation-device/status', verifyToken, reservationDeviceController.getDeviceStatus);
router.post('/reservation-device/enroll', verifyToken, reservationDeviceController.enrollDevice);
router.post('/students/:studentId/reservation-device/reset', verifyAdmin, reservationDeviceController.resetStudentDevice);

// --- MEAL RESERVATION MODULE ---
router.post('/reservations/create', verifyToken, reservationController.saveReservations);
router.get('/reservations/history', verifyToken, reservationController.getReservationsHistory);

// Reservation Aliases for client compatibility
router.post('/reservations', verifyToken, reservationController.saveReservations);
router.post('/reservations/today', verifyToken, reservationController.saveReservations);
router.post('/reserve-meal', verifyToken, reservationController.saveReservations);
router.post('/cancel-reservation', verifyToken, reservationController.cancelReservation);
router.get('/reservations/today', verifyToken, reservationController.getReservationsByDate);

// Live per-meal reservation counts (Supervisor Dashboard)
router.get('/reservations/counts', verifyToken, async (req, res) => {
  try {
    const rawDate = req.query.date;
    const date = (rawDate ? String(rawDate).trim() : null) || getIndiaDateString();
    const cacheKey = `counts:${date}`;
    const cached = readCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const [breakfast, lunch, snacks, dinner] = await Promise.all([
      Reservation.countDocuments({ reservation_date: date, breakfast: true }),
      Reservation.countDocuments({ reservation_date: date, lunch: true }),
      Reservation.countDocuments({ reservation_date: date, snacks: true }),
      Reservation.countDocuments({ reservation_date: date, dinner: true })
    ]);
    const payload = {
      date,
      breakfast,
      lunch,
      snacks,
      dinner,
      breakfast_count: breakfast,
      lunch_count: lunch,
      snacks_count: snacks,
      dinner_count: dinner,
      total: breakfast + lunch + snacks + dinner
    };
    readCache.set(cacheKey, payload, 15000);
    res.status(200).json(payload);
  } catch (err) {
    console.error('[reservations/counts] error:', err);
    res.status(500).json({ error: 'Failed to fetch reservation counts' });
  }
});


// --- DYNAMIC MEAL SETTINGS & SMS MODULE ---
router.get('/meal-settings/today', verifyToken, mealSettingsController.getTodaySettings);
router.get('/meal-settings/:date', verifyToken, mealSettingsController.getSettingsByDate);
router.post('/meal-settings', verifyAdmin, mealSettingsController.saveSettings);
router.post('/meal-settings/copy-tomorrow', verifyAdmin, mealSettingsController.copyTodayToTomorrow);
router.post('/meal-settings/reset-default', verifyAdmin, mealSettingsController.resetToDefault);
router.get('/sms/logs', verifyAdmin, mealSettingsController.getSMSLogs);

// --- ATTENDANCE MODULE ---
router.post('/attendance/mark', verifyToken, attendanceController.markAttendance);
router.get('/attendance/student', verifyToken, attendanceController.getStudentAttendance);
router.get('/attendance/all', verifyAdmin, attendanceController.getAllAttendance);
router.get('/attendance/today', verifyAdmin, nfcController.getTodayNfcAttendance);
router.get('/attendance/history', verifyAdmin, async (req, res) => {
  try {
    const { start, end } = req.query;
    const startDate = start || '2026-05-01';
    const endDate = end || getIndiaDateString();
    
    const attendance = await Attendance.aggregate([
      { $match: { attendance_date: { $gte: startDate, $lte: endDate }, attendance_status: 'present' } },
      { 
        $group: { 
          _id: { date: '$attendance_date', meal: '$meal_type' }, 
          count: { $sum: 1 } 
        } 
      }
    ]);
    
    const map = {};
    attendance.forEach(item => {
      const d = item._id.date;
      if (!map[d]) {
        map[d] = { date: d, breakfast_count: 0, lunch_count: 0, snacks_count: 0, dinner_count: 0 };
      }
      if (item._id.meal === 'breakfast') map[d].breakfast_count = item.count;
      if (item._id.meal === 'lunch') map[d].lunch_count = item.count;
      if (item._id.meal === 'snacks') map[d].snacks_count = item.count;
      if (item._id.meal === 'dinner') map[d].dinner_count = item.count;
    });
    
    const sorted = Object.values(map).sort((a, b) => a.date.localeCompare(b.date));
    res.status(200).json(sorted);
  } catch (err) {
    console.error('Attendance history error:', err);
    res.status(500).json({ error: 'Failed to fetch attendance history' });
  }
});

// NFC Hardware & Dashboard Endpoints
router.post('/nfc/scan', nfcController.scanNfc);
router.get('/nfc/attendance/today', verifyAdmin, nfcController.getTodayNfcAttendance);
router.get('/nfc/non-attending', verifyAdmin, nfcController.getNonAttendingStudents);
router.get('/nfc/reports', verifyAdmin, nfcController.getAttendanceReports);
router.get('/nfc/reports/export', verifyAdmin, nfcController.exportReport);
router.get('/nfc/waste-analytics', verifyAdmin, nfcController.getWasteAnalytics);
router.get('/nfc/dashboard-analytics', verifyAdmin, nfcController.getDashboardAnalytics);
router.get('/nfc/attendance/me', verifyToken, nfcController.getStudentAttendance);
router.get('/nfc/attendance/student/:rollNumber', verifyAdmin, nfcController.getStudentAttendanceByRollNumber);

// Attendance Aliases for client compatibility
router.get('/attendance', verifyToken, attendanceController.getStudentAttendance);

// --- ANALYTICS MODULE ---
router.get('/dashboard', verifyAdmin, analyticsController.getDashboardAnalytics);
router.get('/students/non-attending', verifyAdmin, analyticsController.getNonAttendingStudents);
router.get('/students', verifyAdmin, analyticsController.getStudentsList);
router.get('/leaderboard', verifyToken, analyticsController.getLeaderboard);
router.get('/forecast', verifyToken, analyticsController.getForecast);
router.get('/forecasts', verifyToken, analyticsController.getForecast);

// --- REPORT MODULE ---
router.get('/reports/daily', verifyAdmin, reportController.getDailyReport);
router.get('/reports/weekly', verifyAdmin, reportController.getWeeklyReport);
router.get('/reports/monthly', verifyAdmin, reportController.getMonthlyReport);

// Report Aliases for client compatibility
router.get('/reports', verifyAdmin, reportController.getDailyReport);

// --- NOTIFICATION MODULE ---
router.post('/notifications/create', verifyAdmin, notificationController.createNotification);
router.get('/notifications', verifyToken, notificationController.getNotifications);
router.post('/notifications/register-push-token', verifyToken, notificationController.registerPushToken);
router.post('/notifications/unregister-push-token', verifyToken, notificationController.unregisterPushToken);
router.post('/notifications/test-supervisor-demand', (req, res, next) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({
      success: false,
      error: 'Test notification endpoint is disabled in production environments.'
    });
  }
  return next();
}, verifyAdmin, notificationController.triggerTestSupervisorDemand);

// --- MENU MANAGEMENT MODULE ---
router.get('/menu/today', verifyToken, menuController.getTodayMenu);
router.get('/menu/search', verifyToken, menuController.searchMenu);
router.get('/menu/date/:date', verifyToken, menuController.getMenuByDate);
router.post('/menu', verifyAdmin, menuController.saveDailyMenu);
router.post('/menu/duplicate-yesterday', verifyAdmin, menuController.duplicateYesterday);
router.post('/menu/create', verifyAdmin, menuController.createMenu);
router.put('/menu/update', verifyAdmin, menuController.updateMenu);
router.delete('/menu/delete', verifyAdmin, menuController.deleteMenu);
router.get('/menu', verifyToken, menuController.getTodayMenu);

// --- FEEDBACK & COMPLAINT RESOLUTION MODULE ---
router.post('/feedback', verifyToken, feedbackController.submitFeedback);
router.post('/feedback/submit', verifyToken, feedbackController.submitFeedback);
router.get('/feedback/my', verifyToken, feedbackController.getMyFeedback);
router.get('/feedback/image-quota', verifyToken, feedbackController.getImageQuota);
router.get('/feedback/counts', verifyAdmin, feedbackController.getComplaintCounts);
router.get('/feedback/:id/photo', verifyToken, feedbackController.getFeedbackPhoto);
router.patch('/feedback/:id/status', verifyAdmin, feedbackController.updateComplaintStatus);
router.get('/feedback', verifyAdmin, feedbackController.getAllFeedback);
router.get('/feedback/summary', verifyToken, feedbackController.getFeedbackSummary);
router.get('/ratings/today', verifyToken, ratingsController.getTodayRatings);
router.post('/ratings', verifyToken, ratingsController.saveRating);
router.get('/ratings/analytics', verifyAdmin, ratingsController.getRatingAnalytics);

// --- DEBUG & TIME SIMULATION HELPERS ---
router.get('/debug/time', (req, res, next) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({
      success: false,
      error: 'Debug time endpoint is disabled in production environments.'
    });
  }
  return next();
}, verifyToken, reservationController.getDebugInfo);
router.post('/debug/trigger-notification', (req, res, next) => {
  // Unconditionally block in production before any auth/DB lookup
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({
      success: false,
      error: 'Debug notification endpoint is disabled in production environments.'
    });
  }
  return next();
}, verifyAdmin, async (req, res) => {
  // 1. Unconditionally forbidden on Render production regardless of environment flags
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({
      success: false,
      error: 'Debug notification endpoint is disabled in production environments.'
    });
  }

  // 2. Disabled by default in non-production; requires explicit opt-in flag
  const isExplicitlyEnabled = process.env.ENABLE_DEBUG_NOTIFICATIONS === 'true';
  if (!isExplicitlyEnabled) {
    return res.status(403).json({
      success: false,
      error: 'Debug notification endpoint is disabled by default. Requires ENABLE_DEBUG_NOTIFICATIONS=true in non-production environments.'
    });
  }

  try {
    const { mealType, date, time, phoneNumber } = req.body || {};
    const targetMeal = (mealType || 'lunch').toLowerCase().trim();
    const targetDate = date || getIndiaDateString();
    const targetTime = time || getIndiaTimeString();
    const targetPhone = phoneNumber || '8015667502';

    // 1. Phone number normalization & validation
    const phoneNorm = normalizeIndianPhoneNumber(targetPhone);
    if (!phoneNorm.isValid) {
      return res.status(400).json({
        success: false,
        error: phoneNorm.error,
        sms: {
          accepted: false,
          error: phoneNorm.error
        }
      });
    }

    // 2. Authoritative Reservation count
    const count = await Reservation.countDocuments({
      reservation_date: targetDate,
      [targetMeal]: true
    });

    const dateFormatted = formatDateDisplay(targetDate);
    const mealTitle = targetMeal.charAt(0).toUpperCase() + targetMeal.slice(1);
    const messageBody = `SMART MESS\nReservation Closed\n\nMeal:\n${mealTitle}\n\nDate:\n${dateFormatted}\n\nReservation Closed:\n${targetTime}\n\nTotal Students Reserved:\n${count}\n\nPlease prepare food for approximately ${count} students.\n\nSMART MESS System`;

    // 3. Dispatch SMS through configured provider
    const smsResult = await dispatchSMS({
      to: phoneNorm.e164,
      messageBody,
      metadata: {
        meal: targetMeal,
        date: targetDate,
        cutoff_time: targetTime,
        count
      }
    });

    const smsLog = `Sri Shakthi Smart Mess final ${targetMeal.toUpperCase()} report for ${targetDate}: ${count} student(s) confirmed. Cutoff closed at ${targetTime}. Provider: ${smsResult.provider}, Accepted: ${smsResult.accepted}.`;
    console.log(`[SMS DISPATCH] ${smsLog}`);

    if (!smsResult.accepted) {
      return res.status(200).json({
        success: false,
        message: 'SMS dispatch failed',
        count,
        sms: smsResult,
        error: smsResult.error || 'SMS dispatch failed',
        log: smsLog
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Cutoff notification sent to SMS provider',
      count,
      sms: smsResult,
      log: smsLog
    });
  } catch (err) {
    console.error('Trigger notification error:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to trigger notification',
      sms: {
        accepted: false,
        error: err.message || 'Internal server error'
      }
    });
  }
});

router.get('/diagnostics', verifyAdmin, async (req, res) => {
  const startTime = Date.now();
  try {
    const [studentsCount, supervisorsCount, reservationsCount, attendanceCount] = await Promise.all([
      Student.estimatedDocumentCount(),
      Supervisor.estimatedDocumentCount(),
      Reservation.estimatedDocumentCount(),
      Attendance.estimatedDocumentCount()
    ]);
    
    const { getMongoStats } = require('../config/mongodb');
    const dbStats = await getMongoStats();
    const serverStatusAvailable = Boolean(dbStats && !dbStats.error);
    const isConnected = mongoose.connection.readyState === 1;

    const duration = Date.now() - startTime;
    const emailStatus = getEmailProviderStatus();
    const { getActiveSupervisorSmsRecipients } = require('../services/notificationService');
    const smsRecipients = await getActiveSupervisorSmsRecipients().catch(() => []);
    const supervisorSmsConfigured = Boolean(
      process.env.FAST2SMS_API_KEY || process.env.TWILIO_ACCOUNT_SID || process.env.MSG91_AUTH_KEY
    );
    const [studentPushTokenCount, supervisorPushTokenCount] = await Promise.all([
      Student.countDocuments({ status: 'active', pushToken: { $ne: null } }).catch(() => 0),
      Supervisor.countDocuments({ pushToken: { $ne: null } }).catch(() => 0)
    ]);
    return res.status(200).json({
      status: 'online',
      databaseStatus: isConnected ? 'connected' : 'disconnected',
      connectionStatus: isConnected ? 'Connected' : 'Disconnected',
      serverStatusAvailable,
      emailProviderConfigured: emailStatus.emailProviderConfigured,
      emailProvider: emailStatus.emailProvider,
      cutoffEmailConfigured: emailStatus.emailProviderConfigured,
      supervisorSmsRecipientCount: smsRecipients.length,
      supervisorSmsConfigured,
      studentPushTokenCount,
      supervisorPushTokenCount,
      totalStudents: studentsCount,
      totalSupervisors: supervisorsCount,
      totalReservations: reservationsCount,
      totalAttendance: attendanceCount,
      maxPoolSizeConfig: parseInt(process.env.MONGO_MAX_POOL_SIZE || '40', 10),
      workerCountConfig: parseInt(process.env.WORKER_COUNT || '1', 10),
      responseTimeMs: duration,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    console.error("Mongo Error Details:", err);
    return res.status(500).json({
      status: 'online',
      databaseName: 'MongoDB Atlas',
      connectionStatus: 'Error',
      error: 'Database diagnostics unavailable.',
      timestamp: new Date().toISOString()
    });
  }
});

// Public, cached app-version endpoint (Upgrade 5)
router.get('/app-version', (req, res) => {
  const cacheKey = 'app:version';
  const cached = readCache.get(cacheKey);
  if (cached) {
    return res.status(200).json(cached);
  }
  const payload = {
    latestVersion: process.env.APP_LATEST_VERSION || '9.0.0',
    minVersion: process.env.APP_MIN_VERSION || '9.0.0',
    apkUrl: process.env.APP_APK_URL || '',
    releaseNotes: process.env.APP_RELEASE_NOTES || '',
  };
  readCache.set(cacheKey, payload, 30000);
  return res.status(200).json(payload);
});

// Supervisor-only persisted cutoff-summary notification feed
router.get('/notifications/supervisor-feed', verifyAdmin, async (req, res) => {
  try {
    const NotificationDispatchLog = require('../models/NotificationDispatchLog');
    const items = await NotificationDispatchLog.find({
      triggerKind: { $in: ['CUTOFF_SUMMARY_PUSH', 'CUTOFF_SUMMARY_EMAIL', 'FINAL'] }
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();
    return res.status(200).json({ items });
  } catch (err) {
    console.error('[supervisor-feed] error:', err.message);
    return res.status(500).json({ error: 'Failed to load supervisor notification feed.' });
  }
});

// Authenticated Expo push token registration (Upgrade 3)
router.post('/notifications/push-token', verifyToken, async (req, res) => {
  try {
    const token = typeof req.body?.pushToken === 'string' ? req.body.pushToken.trim() : '';
    if (!/^ExponentPushToken\[.+\]$/.test(token)) {
      return res.status(400).json({ error: 'Valid ExponentPushToken[...] is required.' });
    }
    const rollNumber = req.userRoll || req.user?.rollNumber || req.user?.roll_number;
    const userId = req.userId || req.user?.id;
    const role = String(req.userRole || req.user?.role || '').toLowerCase().trim();
    if (role === 'supervisor') {
      await Supervisor.findOneAndUpdate({ _id: userId }, { $set: { pushToken: token } }, { new: true });
    } else {
      const query = rollNumber ? { roll_number: rollNumber } : { _id: userId };
      await Student.findOneAndUpdate(query, { $set: { pushToken: token } }, { new: true });
    }
    return res.status(200).json({ success: true, pushToken: token });
  } catch (err) {
    console.error('[push-token] error:', err.message);
    return res.status(500).json({ error: 'Failed to save push token.' });
  }
});

module.exports = router;
