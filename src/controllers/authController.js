const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const Student = require('../models/Student');
const Supervisor = require('../models/Supervisor');
const { isValidEmail, isValidPassword, validateIndianMobile } = require('../utils/validationUtils');
const rateLimiter = require('../middleware/rateLimiter');
require('dotenv').config();

const { getJwtSecret, getAdminSecret } = require('../middleware/auth');
const { disconnectUserSockets } = require('../utils/socketUtils');
const { sendEmailOtp } = require('../services/emailOtpService');

function hashOtp(otp) {
  const secret = process.env.JWT_SECRET || 'smart-mess-otp-fallback';
  return crypto.createHmac('sha256', secret).update(String(otp).trim()).digest('hex');
}

function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkSupervisorInviteCode(candidate) {
  const expected = process.env.SUPERVISOR_INVITE_CODE;
  const trimmedExpected = expected ? String(expected).trim() : '';
  if (!trimmedExpected) {
    return {
      ok: false,
      status: 503,
      error: 'Supervisor registration passcode is not configured on the server.'
    };
  }
  const trimmedCandidate = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmedCandidate) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid supervisor registration passcode.'
    };
  }
  if (!timingSafeCompare(trimmedCandidate, trimmedExpected)) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid supervisor registration passcode.'
    };
  }
  return { ok: true, status: 200 };
}

// POST /api/auth/verify-supervisor-code
const verifySupervisorCode = async (req, res) => {
  const candidate =
    req.body.passcode ||
    req.body.code ||
    req.body.inviteCode ||
    req.body.invite_code ||
    req.body.authorization_code;
  const result = checkSupervisorInviteCode(candidate);
  if (!result.ok) {
    if (result.status === 403) {
      rateLimiter.recordFailedPasscodeAttempt(req);
    }
    return res.status(result.status).json({ error: result.error });
  }
  rateLimiter.resetFailedPasscodeAttempts(req);
  return res.status(200).json({ valid: true, message: 'Supervisor passcode verified.' });
};

// Register Student
const studentRegister = async (req, res) => {
  console.log("Registration Request Received");
  const { name, roll_number, department, hostel_block, room_number, mobile_number, email, password } = req.body;

  // Role safety: Public student registration ALWAYS forces role: 'student' and ignores any client-supplied role field.
  if (req.body.employee_id && !roll_number) {
    return res.status(400).json({ error: 'Student registration cannot contain employee_id.', field: 'employee_id' });
  }

  // 1. Required fields
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.', field: 'name' });
  }
  if (!roll_number || typeof roll_number !== 'string' || !roll_number.trim()) {
    return res.status(400).json({ error: 'Roll Number is required.', field: 'roll_number' });
  }
  if (!department || typeof department !== 'string' || !department.trim()) {
    return res.status(400).json({ error: 'Department is required.', field: 'department' });
  }

  // 2. Email validation
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.', field: 'email' });
  }

  // 3. Mobile number validation (mandatory valid Indian 10-digit number)
  const phoneResult = validateIndianMobile(mobile_number || req.body.phone);
  if (!phoneResult.isValid) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number.', field: 'mobile_number' });
  }

  // 4. Password validation (minimum 8 characters, reject 0-7, never trim)
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: 'Password must contain at least 8 characters.', field: 'password' });
  }

  const normalizedRoll = roll_number.trim().toUpperCase();
  const normalizedEmail = email.trim().toLowerCase();
  const canonicalPhone = phoneResult.national;

  try {
    const existingRoll = await Student.findOne({ roll_number: normalizedRoll });
    if (existingRoll) {
      return res.status(400).json({ error: 'Roll Number already exists' });
    }

    const existingEmail = await Student.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const student = await Student.create({
      name: name.trim(),
      roll_number: normalizedRoll,
      department: department.trim(),
      hostel_block: hostel_block ? hostel_block.trim() : 'A',
      room_number: room_number ? room_number.trim() : '101',
      phone: canonicalPhone,
      email: normalizedEmail,
      password: passwordHash,
      role: 'student',
      status: 'active'
    });

    res.status(201).json({ success: true, message: 'Student registered successfully', studentId: student._id });
    console.log("Student Registered Successfully");
  } catch (error) {
    if (error.code === 11000) {
      const keyName = Object.keys(error.keyPattern || {})[0] || 'Roll Number/Email';
      return res.status(400).json({ error: `${keyName} already exists` });
    }
    console.error("Mongo Error Details:", error);
    res.status(500).json({ error: error.message || 'Database error during registration' });
  }
};

// Register Supervisor
const supervisorRegister = async (req, res) => {
  console.log("Supervisor Registration Request Received");
  const { name, employee_id, roll_number, department, mobile_number, email, password, role } = req.body;

  // Role safety: Reject any attempt to self-assign admin
  const normalizedRole = typeof role === 'string' ? role.trim().toLowerCase() : 'supervisor';
  if (normalizedRole === 'admin') {
    return res.status(403).json({ error: 'Direct Admin registration is prohibited.', field: 'role' });
  }
  if (normalizedRole !== 'supervisor') {
    return res.status(400).json({ error: 'Invalid role for Supervisor registration.', field: 'role' });
  }

  // Authorization check: Supervisor creation requires verified admin provisioning or admin authorization key
  let isAuthorized = false;

  const reqHeaders = req.headers || {};

  // Option A: Authenticated Admin via Bearer JWT
  const authHeader = reqHeaders['authorization'];
  const bearerToken = authHeader && authHeader.split(' ')[1];
  if (bearerToken) {
    try {
      const decoded = jwt.verify(bearerToken, getJwtSecret(), { algorithms: ['HS256'] });
      if (decoded && (decoded.role === 'admin' || decoded.role === 'manager')) {
        isAuthorized = true;
      }
    } catch (e) {
      // Token invalid or expired
    }
  }

  // Option B: Supervisor one-time registration passcode (SUPERVISOR_INVITE_CODE) or pre-shared admin secret
  const adminKey = reqHeaders['x-admin-key'] || reqHeaders['x-admin-secret'];
  const inviteCode = req.body.passcode || req.body.invite_code || req.body.authorization_code || req.body.admin_code || req.body.admin_secret || req.body.invitation_code || reqHeaders['x-supervisor-invite-code'];

  if (!isAuthorized) {
    const inviteCheck = checkSupervisorInviteCode(inviteCode);
    if (inviteCheck.ok) {
      isAuthorized = true;
      rateLimiter.resetFailedPasscodeAttempts(req);
    } else {
      const expectedSecret = getAdminSecret();
      if (expectedSecret && (timingSafeCompare(adminKey, expectedSecret) || timingSafeCompare(inviteCode, expectedSecret))) {
        isAuthorized = true;
        rateLimiter.resetFailedPasscodeAttempts(req);
      } else {
        if (inviteCheck.status === 503 && process.env.NODE_ENV === 'production') {
          return res.status(503).json({
            error: inviteCheck.error,
            code: 'SUPERVISOR_INVITE_UNCONFIGURED'
          });
        }
        rateLimiter.recordFailedPasscodeAttempt(req);
        return res.status(403).json({
          error: 'Supervisor registration requires authorized admin provisioning or a valid authorization code.',
          code: 'UNAUTHORIZED_SUPERVISOR_PROVISIONING'
        });
      }
    }
  }

  const supervisorId = employee_id || roll_number;

  // 1. Required fields
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.', field: 'name' });
  }
  if (!supervisorId || typeof supervisorId !== 'string' || !supervisorId.trim()) {
    return res.status(400).json({ error: 'Employee ID is required.', field: 'employee_id' });
  }

  // 2. Email validation
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.', field: 'email' });
  }

  // 3. Mobile number validation (mandatory valid Indian 10-digit number)
  const phoneResult = validateIndianMobile(mobile_number || req.body.phone);
  if (!phoneResult.isValid) {
    return res.status(400).json({ error: 'Enter a valid 10-digit mobile number.', field: 'mobile_number' });
  }

  // 4. Password validation (minimum 8 characters, reject 0-7, never trim)
  if (!isValidPassword(password)) {
    return res.status(400).json({ error: 'Password must contain at least 8 characters.', field: 'password' });
  }

  const normalizedId = supervisorId.trim();
  const normalizedEmail = email.trim().toLowerCase();
  const canonicalPhone = phoneResult.national;

  try {
    const existingId = await Supervisor.findOne({ supervisor_id: normalizedId });
    if (existingId) {
      return res.status(400).json({ error: 'Employee ID already exists' });
    }

    const existingEmail = await Supervisor.findOne({ email: normalizedEmail });
    if (existingEmail) {
      return res.status(400).json({ error: 'Email already registered' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const supervisor = await Supervisor.create({
      name: name.trim(),
      supervisor_id: normalizedId,
      phone: canonicalPhone,
      email: normalizedEmail,
      password: passwordHash,
      role: 'supervisor'
    });

    res.status(201).json({ success: true, message: 'Supervisor registered successfully', supervisorId: supervisor._id });
    console.log("Supervisor Registered Successfully");
  } catch (error) {
    if (error.code === 11000) {
      const keyName = Object.keys(error.keyPattern || {})[0] || 'Employee ID/Email';
      return res.status(400).json({ error: `${keyName} already exists` });
    }
    console.error("Mongo Error Details:", error);
    res.status(500).json({ error: error.message || 'Database connection failed' });
  }
};

// Student Login
const studentLogin = async (req, res) => {
  const rawId = req.body.email || req.body.roll_number || req.body.username || req.body.supervisor_id || req.body.employee_id;
  const password = req.body.password;

  if (!rawId || !password) {
    return res.status(400).json({ error: "Email/Roll Number and password are required" });
  }

  const cleanId = String(rawId).trim();
  const upperId = cleanId.toUpperCase();
  const lowerId = cleanId.toLowerCase();
  const requestedRole = typeof req.body.role === "string" ? req.body.role.trim().toLowerCase() : null;

  try {
    // If client explicitly requested supervisor role, check supervisor collection first
    if (requestedRole === "supervisor" || requestedRole === "admin") {
      const supervisor = await Supervisor.findOne({
        $or: [
          { supervisor_id: { $in: [cleanId, upperId, lowerId] } },
          { email: { $in: [cleanId, lowerId, upperId] } }
        ]
      });

      if (supervisor) {
        let isMatch = false;
        try {
          isMatch = await bcrypt.compare(password, supervisor.password);
        } catch (e) {
          isMatch = false;
        }

        if (!isMatch) {
          return res.status(400).json({ error: "Invalid password" });
        }

        const supRole = supervisor.role || "supervisor";
        const token = jwt.sign(
          { studentId: supervisor._id, rollNumber: supervisor.supervisor_id, role: supRole, name: supervisor.name, tv: supervisor.tokenVersion ?? 0 },
          getJwtSecret(),
          { expiresIn: "30d" }
        );

        console.log("Login Successful (Supervisor via explicit role)");

        return res.status(200).json({
          token,
          user: {
            id: supervisor._id,
            name: supervisor.name,
            roll_number: supervisor.supervisor_id,
            department: supervisor.department || "Administration",
            email: supervisor.email,
            role: supRole
          }
        });
      }
    }

    // 1. Check student collection first (case-insensitive for roll_number and email)
    const student = await Student.findOne({
      $or: [
        { email: { $in: [cleanId, lowerId, upperId] } },
        { roll_number: { $in: [cleanId, upperId, lowerId] } }
      ]
    });

    if (student) {
      let isMatch = false;
      try {
        isMatch = await bcrypt.compare(password, student.password);
      } catch (e) {
        isMatch = false;
      }

      if (!isMatch) {
        return res.status(400).json({ error: "Invalid password" });
      }

      const token = jwt.sign(
        { studentId: student._id, rollNumber: student.roll_number, role: "student", name: student.name, tv: student.tokenVersion ?? 0 },
        getJwtSecret(),
        { expiresIn: "7d" }
      );

      console.log("Login Successful (Student)");

      return res.status(200).json({
        token,
        user: {
          id: student._id,
          name: student.name,
          roll_number: student.roll_number,
          department: student.department,
          email: student.email,
          role: "student"
        }
      });
    }

    // 2. Fallback check supervisor collection if student not found
    const supervisor = await Supervisor.findOne({
      $or: [
        { supervisor_id: { $in: [cleanId, upperId, lowerId] } },
        { email: { $in: [cleanId, lowerId, upperId] } }
      ]
    });

    if (supervisor) {
      let isMatch = false;
      try {
        isMatch = await bcrypt.compare(password, supervisor.password);
      } catch (e) {
        isMatch = false;
      }
      if (!isMatch) {
        return res.status(400).json({ error: "Invalid password" });
      }

      const supRole = supervisor.role || "supervisor";
      const token = jwt.sign(
        { studentId: supervisor._id, rollNumber: supervisor.supervisor_id, role: supRole, name: supervisor.name, tv: supervisor.tokenVersion ?? 0 },
        getJwtSecret(),
        { expiresIn: "30d" }
      );
      console.log("Login Successful (Supervisor)");
      return res.status(200).json({
        token,
        user: {
          id: supervisor._id,
          name: supervisor.name,
          roll_number: supervisor.supervisor_id,
          department: supervisor.department || "Administration",
          email: supervisor.email,
          role: supRole
        }
      });
    }

    return res.status(400).json({ error: "Invalid email or password" });
  } catch (error) {
    console.error("Mongo Error Details:", error);
    res.status(500).json({ error: "Database connection failed" });
  }
};

// Supervisor Login
const supervisorLogin = async (req, res) => {
  const rawUser = req.body.username || req.body.roll_number || req.body.employee_id || req.body.email || req.body.supervisor_id;
  const password = req.body.password;

  if (!rawUser || !password) {
    return res.status(400).json({ error: "Username/Email and password are required" });
  }

  const cleanUser = String(rawUser).trim();
  const upperUser = cleanUser.toUpperCase();
  const lowerUser = cleanUser.toLowerCase();

  try {
    const supervisor = await Supervisor.findOne({
      $or: [
        { supervisor_id: { $in: [cleanUser, upperUser, lowerUser] } },
        { email: { $in: [cleanUser, lowerUser, upperUser] } }
      ]
    });

    if (!supervisor) {
      return res.status(400).json({ error: "Invalid username/email or password" });
    }

    let isMatch = false;
    try {
      isMatch = await bcrypt.compare(password, supervisor.password);
    } catch (e) {
      isMatch = false;
    }

    if (!isMatch) {
      return res.status(400).json({ error: "Invalid password" });
    }

    const supRole = supervisor.role || "supervisor";
    const token = jwt.sign(
      { studentId: supervisor._id, rollNumber: supervisor.supervisor_id, role: supRole, name: supervisor.name, tv: supervisor.tokenVersion ?? 0 },
      getJwtSecret(),
      { expiresIn: "30d" }
    );

    console.log("Login Successful (Supervisor Endpoint)");

    res.status(200).json({
      token,
      user: {
        id: supervisor._id,
        name: supervisor.name,
        roll_number: supervisor.supervisor_id,
        department: supervisor.department || "Administration",
        email: supervisor.email,
        role: supRole
      }
    });
  } catch (error) {
    console.error("Mongo Error Details:", error);
    res.status(500).json({ error: "Database connection failed" });
  }
};

const getMe = async (req, res) => {
  try {
    const normRole = (req.userRole || '').toString().toLowerCase().trim();
    const isSupRole = normRole === 'supervisor' || normRole === 'admin' || normRole === 'manager';
    
    if (isSupRole) {
      const supervisor = await Supervisor.findById(req.userId);
      if (supervisor) {
        return res.status(200).json({
          id: supervisor._id,
          name: supervisor.name,
          roll_number: supervisor.supervisor_id,
          department: supervisor.department || 'Administration',
          email: supervisor.email,
          role: supervisor.role || 'supervisor'
        });
      }
    }

    const student = await Student.findById(req.userId);
    if (student) {
      return res.status(200).json({
        id: student._id,
        name: student.name,
        roll_number: student.roll_number,
        department: student.department,
        email: student.email,
        role: 'student'
      });
    }

    const supervisorFallback = await Supervisor.findById(req.userId);
    if (supervisorFallback) {
      return res.status(200).json({
        id: supervisorFallback._id,
        name: supervisorFallback.name,
        roll_number: supervisorFallback.supervisor_id,
        department: supervisorFallback.department || 'Administration',
        email: supervisorFallback.email,
        role: supervisorFallback.role || 'supervisor'
      });
    }

    return res.status(404).json({ error: 'User not found' });
  } catch (error) {
    console.error('Get me error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// Change Password
const changePassword = async (req, res) => {
  const userId = req.userId;
  const { current_password, new_password, confirm_password, identifier } = req.body;

  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Current password and new password are required.' });
  }

  if (!isValidPassword(new_password)) {
    return res.status(400).json({ error: 'New password must contain at least 8 characters.' });
  }

  if (confirm_password && new_password !== confirm_password) {
    return res.status(400).json({ error: 'New password and confirmation do not match.' });
  }

  try {
    let user = null;
    let isStudent = false;

    if (userId) {
      user = await Student.findById(userId);
      if (user) {
        isStudent = true;
      } else {
        user = await Supervisor.findById(userId);
      }
      if (user && identifier) {
        const bodyId = String(identifier).trim().toLowerCase();
        const userRoll = (user.roll_number || user.supervisor_id || '').toLowerCase();
        const userEmail = (user.email || '').toLowerCase();
        if (bodyId !== userRoll && bodyId !== userEmail) {
          return res.status(403).json({ error: 'Cannot change password of another account.' });
        }
      }
    } else if (identifier) {
      // Unauthenticated change password with identifier + current password verification
      user = await Student.findOne({
        $or: [{ email: identifier }, { roll_number: identifier }]
      });
      if (user) {
        isStudent = true;
      } else {
        user = await Supervisor.findOne({
          $or: [{ email: identifier }, { supervisor_id: identifier }]
        });
      }
    } else {
      return res.status(400).json({ error: 'Account identifier is required.' });
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    let isMatch = false;
    try {
      isMatch = await bcrypt.compare(current_password, user.password);
    } catch (e) {
      isMatch = false;
    }

    if (!isMatch) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(new_password, salt);

    user.password = passwordHash;
    user.tokenVersion = (typeof user.tokenVersion === 'number' ? user.tokenVersion : 0) + 1;
    await user.save();
    disconnectUserSockets(req.app, user._id);

    console.log(`Password changed successfully for ${isStudent ? 'student' : 'supervisor'}: ${user.email || user.roll_number}`);

    res.status(200).json({
      success: true,
      message: 'Password changed successfully. Please log in with your new password.'
    });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Database error during password change.' });
  }
};

// Forgot Password Request — Brevo/Resend Email-only 6-digit OTP (zero SMS)
const forgotPassword = async (req, res) => {
  const { identifier } = req.body || {};
  if (!identifier || typeof identifier !== 'string' || !identifier.trim()) {
    return res.status(400).json({ error: 'Roll number or Email is required.' });
  }

  const cleanId = identifier.trim();
  const lowerId = cleanId.toLowerCase();
  const maskedId = cleanId.length > 4 ? `${cleanId.slice(0, 2)}***${cleanId.slice(-2)}` : '***';
  console.log(`[AUTH-RECOVERY] Password recovery inquiry received for [${maskedId}]`);

  const genericResponse = {
    success: true,
    message: 'If an account matches this identifier, a 6-digit verification code has been sent to the registered email address.'
  };

  try {
    let user = await Student.findOne({
      $or: [{ email: lowerId }, { roll_number: cleanId.toUpperCase() }],
      status: 'active'
    });
    if (!user) {
      user = await Supervisor.findOne({
        $or: [{ email: lowerId }, { supervisor_id: cleanId.toUpperCase() }]
      });
    }

    if (!user || !user.email) {
      return res.status(200).json(genericResponse);
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    user.resetOtpHash = hashOtp(otp);
    user.resetOtpExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    user.resetOtpAttempts = 0;
    user.resetOtpUsed = false;
    await user.save();

    await sendEmailOtp({
      toEmail: user.email,
      otp,
      rollNumber: user.roll_number || user.supervisor_id || user.name
    });

    return res.status(200).json(genericResponse);
  } catch (error) {
    console.error('Forgot password error:', error.message);
    return res.status(500).json({ error: 'Service error processing recovery request.' });
  }
};

// Verify 6-digit Reset OTP without consuming it (gates New Password step on frontend)
const verifyResetOtp = async (req, res) => {
  const { identifier, email, otp } = req.body || {};
  const rawId = typeof identifier === 'string' && identifier.trim()
    ? identifier.trim()
    : (typeof email === 'string' ? email.trim() : '');
  const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';

  if (!rawId || !/^\d{6}$/.test(cleanOtp)) {
    return res.status(400).json({ error: 'Valid identifier and 6-digit verification code are required.' });
  }

  try {
    const lowerId = rawId.toLowerCase();
    let user = await Student.findOne({
      $or: [{ email: lowerId }, { roll_number: rawId.toUpperCase() }],
      status: 'active'
    });
    if (!user) {
      user = await Supervisor.findOne({
        $or: [{ email: lowerId }, { supervisor_id: rawId.toUpperCase() }]
      });
    }

    if (
      !user ||
      !user.resetOtpHash ||
      user.resetOtpUsed ||
      !user.resetOtpExpiresAt ||
      user.resetOtpExpiresAt.getTime() < Date.now() ||
      (user.resetOtpAttempts || 0) >= 5
    ) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const candidateHash = hashOtp(cleanOtp);
    if (!timingSafeCompare(user.resetOtpHash, candidateHash)) {
      const nextAttempts = (user.resetOtpAttempts || 0) + 1;
      user.resetOtpAttempts = nextAttempts;
      if (nextAttempts >= 5) {
        user.resetOtpHash = null;
        user.resetOtpExpiresAt = null;
        user.resetOtpUsed = true;
      }
      await user.save();
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    return res.status(200).json({ verified: true, message: 'Verification code confirmed.' });
  } catch (error) {
    console.error('Verify reset OTP error:', error.message);
    return res.status(500).json({ error: 'Service error verifying code.' });
  }
};

// Reset Password with 6-digit Email OTP — timingSafeEqual + 5-attempt lockout + tokenVersion bump
const resetPassword = async (req, res) => {
  const { identifier, email, otp, newPassword } = req.body || {};
  const rawId = typeof identifier === 'string' && identifier.trim()
    ? identifier.trim()
    : (typeof email === 'string' ? email.trim() : '');
  const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';

  if (!rawId || !cleanOtp || !newPassword) {
    return res.status(400).json({ error: 'Identifier, OTP, and newPassword are required.' });
  }

  if (!isValidPassword(newPassword)) {
    return res.status(400).json({ error: 'Password must be at least 8 characters and include letters and numbers.' });
  }

  try {
    const lowerId = rawId.toLowerCase();
    let user = await Student.findOne({
      $or: [{ email: lowerId }, { roll_number: rawId.toUpperCase() }],
      status: 'active'
    });
    if (!user) {
      user = await Supervisor.findOne({
        $or: [{ email: lowerId }, { supervisor_id: rawId.toUpperCase() }]
      });
    }

    if (
      !user ||
      !user.resetOtpHash ||
      user.resetOtpUsed ||
      !user.resetOtpExpiresAt ||
      user.resetOtpExpiresAt.getTime() < Date.now() ||
      (user.resetOtpAttempts || 0) >= 5
    ) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const candidateHash = hashOtp(cleanOtp);
    if (!timingSafeCompare(user.resetOtpHash, candidateHash)) {
      const nextAttempts = (user.resetOtpAttempts || 0) + 1;
      user.resetOtpAttempts = nextAttempts;
      if (nextAttempts >= 5) {
        user.resetOtpHash = null;
        user.resetOtpExpiresAt = null;
        user.resetOtpUsed = true;
      }
      await user.save();
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetOtpUsed = true;
    user.resetOtpHash = null;
    user.resetOtpExpiresAt = null;
    user.resetOtpAttempts = 0;
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    disconnectUserSockets(req.app, user._id);

    return res.status(200).json({
      success: true,
      message: 'Password has been reset successfully. Please sign in with your new password.'
    });
  } catch (error) {
    console.error('Reset password error:', error.message);
    return res.status(500).json({ error: 'Service error resetting password.' });
  }
};

// Authenticated Logout — increments tokenVersion to revoke the active JWT immediately
const logoutUser = async (req, res) => {
  try {
    const role = String(req.userRole || '').toLowerCase().trim();
    const userId = req.userId;
    if (userId && role === 'student') {
      await Student.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } });
      disconnectUserSockets(req.app, userId);
    } else if (userId && (role === 'supervisor' || role === 'admin' || role === 'manager')) {
      await Supervisor.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } });
      disconnectUserSockets(req.app, userId);
    }
    return res.status(200).json({ success: true, message: 'Logged out successfully.' });
  } catch (error) {
    console.error('Logout revocation error:', error);
    return res.status(500).json({ error: 'Failed to revoke session.' });
  }
};

module.exports = {
  verifySupervisorCode,
  studentRegister,
  supervisorRegister,
  studentLogin,
  supervisorLogin,
  getMe,
  changePassword,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  logoutUser
};
