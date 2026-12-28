const mongoose = require('mongoose');
const Attendance = require('../models/Attendance');
const Student = require('../models/Student');
const { getIndiaDateString } = require('../utils/dateUtils');

// Permitted status and verification method configurations
const VALID_ATTENDANCE_STATUSES = ['present', 'absent'];
const VALID_VERIFICATION_METHODS = ['supervisor', 'manual', 'nfc', 'qr', 'biometric'];
const SUPERVISOR_ROLES = ['supervisor', 'admin', 'manager'];

// POST /api/attendance/mark
// POLICY: Mess attendance requires Supervisor or hardware NFC scanner authorization.
// Students are blocked from self-marking attendance directly.
const markAttendance = async (req, res) => {
  const userId = req.userId;
  const userRole = req.userRole;

  // 1. Strict Authentication & Role Claim Verification
  if (!userId || !userRole) {
    return res.status(401).json({ error: 'Authentication and verified role claim required to mark attendance.' });
  }

  // 2. Enforce Approved Attendance Policy: Block Student Self-Attendance
  if (userRole === 'student') {
    return res.status(403).json({
      error: 'Forbidden: Attendance marking requires Supervisor or verified NFC scanner authorization. Students cannot mark attendance directly.'
    });
  }

  if (!SUPERVISOR_ROLES.includes(userRole)) {
    return res.status(403).json({ error: 'Forbidden: Unsupported user role for attendance marking.' });
  }

  const { meal_type } = req.body;
  if (!meal_type || typeof meal_type !== 'string') {
    return res.status(400).json({ error: 'Meal Type is required.' });
  }

  const normMeal = meal_type.trim().toLowerCase();
  const validMeals = ['breakfast', 'lunch', 'dinner'];
  if (!validMeals.includes(normMeal)) {
    return res.status(400).json({ error: 'Invalid meal type. Must be breakfast, lunch, or dinner.' });
  }

  // 3. Validate attendance_status against explicitly permitted values
  const rawStatus = req.body.attendance_status !== undefined
    ? String(req.body.attendance_status).trim().toLowerCase()
    : 'present';
  if (!VALID_ATTENDANCE_STATUSES.includes(rawStatus)) {
    return res.status(400).json({ error: 'Invalid attendance status. Permitted values: present, absent.' });
  }

  // 4. Validate verification_method
  let methodVal = 'supervisor';
  if (req.body.verification_method !== undefined) {
    const rawMethod = String(req.body.verification_method).trim().toLowerCase();
    if (!VALID_VERIFICATION_METHODS.includes(rawMethod)) {
      return res.status(400).json({ error: 'Invalid verification method.' });
    }
    methodVal = rawMethod;
  }

  // 5. Validate attendance date
  const todayStr = getIndiaDateString();
  const requestedDate = req.body.attendance_date || req.body.date;
  let attendance_date = todayStr;

  if (requestedDate) {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(requestedDate)) {
      return res.status(400).json({ error: 'Invalid date format. Expected YYYY-MM-DD.' });
    }
    // Attendance date cannot be in the future
    if (requestedDate > todayStr) {
      return res.status(400).json({ error: 'Attendance date cannot be in the future.' });
    }
    attendance_date = requestedDate;
  }

  try {
    const targetStudentId = req.body.student_id;
    const targetRoll = req.body.roll_number ? String(req.body.roll_number).trim().toUpperCase() : null;

    if (!targetStudentId && !targetRoll) {
      return res.status(400).json({ error: 'Student ID or Roll Number is required to mark attendance.' });
    }

    let studentById = null;
    let studentByRoll = null;

    // Strict validation of student_id if provided
    if (targetStudentId) {
      if (!mongoose.isValidObjectId(targetStudentId)) {
        return res.status(400).json({ error: 'Invalid Student ID format.' });
      }
      studentById = await Student.findById(targetStudentId);
      if (!studentById) {
        return res.status(404).json({ error: 'Student not found with provided Student ID.' });
      }
    }

    // Strict validation of roll_number if provided
    if (targetRoll) {
      studentByRoll = await Student.findOne({ roll_number: targetRoll });
      if (!studentByRoll) {
        return res.status(404).json({ error: 'Student not found with provided Roll Number.' });
      }
    }

    // If both are provided, both MUST resolve to the same Student
    if (targetStudentId && targetRoll) {
      if (String(studentById._id) !== String(studentByRoll._id) || studentById.roll_number.toUpperCase() !== targetRoll) {
        return res.status(400).json({ error: 'Conflicting Student ID and Roll Number provided. Both must resolve to the same student.' });
      }
    }

    const student = studentById || studentByRoll;
    if (!student) {
      return res.status(404).json({ error: 'Cannot mark attendance: Student identity not found.' });
    }

    const rNumber = student.roll_number.toUpperCase();

    // Concurrency safe upsert with compound unique index
    let attendanceRecord;
    try {
      attendanceRecord = await Attendance.findOneAndUpdate(
        {
          roll_number: rNumber,
          attendance_date,
          meal_type: normMeal
        },
        {
          $set: {
            student_id: student._id,
            roll_number: rNumber,
            meal_type: normMeal,
            attendance_date,
            attendance_status: rawStatus,
            verification_method: methodVal
          }
        },
        { upsert: true, new: true, returnDocument: 'after' }
      );
    } catch (upsertError) {
      if (upsertError.code === 11000) {
        // Race condition: another thread inserted between find and upsert. Recover by updating existing document.
        attendanceRecord = await Attendance.findOneAndUpdate(
          {
            roll_number: rNumber,
            attendance_date,
            meal_type: normMeal
          },
          {
            $set: {
              student_id: student._id,
              roll_number: rNumber,
              meal_type: normMeal,
              attendance_date,
              attendance_status: rawStatus,
              verification_method: methodVal
            }
          },
          { new: true, returnDocument: 'after' }
        );
      } else {
        throw upsertError;
      }
    }

    return res.status(200).json({ message: 'Attendance marked successfully', record: attendanceRecord });
  } catch (error) {
    console.error('Mark attendance error:', error);
    return res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/attendance/student
const getStudentAttendance = async (req, res) => {
  const userId = req.userId;
  const userRoll = req.userRoll;
  const userRole = req.userRole;

  // 1. Strict Authentication & Role Claim Verification
  if (!userId || !userRole) {
    return res.status(401).json({ error: 'Authentication and verified role claim required.' });
  }

  const validRoles = ['student', ...SUPERVISOR_ROLES];
  if (!validRoles.includes(userRole)) {
    return res.status(403).json({ error: 'Forbidden: Unsupported user role.' });
  }

  try {
    if (userRole === 'student') {
      let studentById = null;
      let studentByRoll = null;

      if (mongoose.isValidObjectId(userId)) {
        studentById = await Student.findById(userId);
      }
      if (userRoll) {
        studentByRoll = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() });
      }

      // Check consistency between token claims
      if (studentById && userRoll && studentById.roll_number.toUpperCase() !== String(userRoll).trim().toUpperCase()) {
        return res.status(403).json({ error: 'Forbidden: Token identity claims are contradictory.' });
      }
      if (studentByRoll && mongoose.isValidObjectId(userId) && String(studentByRoll._id) !== String(userId)) {
        return res.status(403).json({ error: 'Forbidden: Token identity claims are contradictory.' });
      }

      const student = studentById || studentByRoll;

      const orConditions = [];
      if (student) {
        orConditions.push({ student_id: student._id });
        orConditions.push({ roll_number: student.roll_number.toUpperCase() });
      } else if (userRoll) {
        // Supported fallback for tokens carrying verified roll claim
        orConditions.push({ roll_number: String(userRoll).trim().toUpperCase() });
      }

      // If token identity is unresolvable in database and has no verified userRoll claim, fail closed (404)
      if (orConditions.length === 0) {
        return res.status(404).json({ error: 'Authenticated student account could not be found. Please reauthenticate.' });
      }

      // Prevent cross-account data leaks
      const requestedRoll = (req.query && req.query.roll_number) ? String(req.query.roll_number).trim().toUpperCase() : null;
      const effectiveRoll = student ? student.roll_number.toUpperCase() : String(userRoll).trim().toUpperCase();

      if (requestedRoll && requestedRoll !== effectiveRoll) {
        return res.status(403).json({ error: 'Forbidden: Cannot access attendance records of another student.' });
      }

      // Strictly query authenticated student's records (capped at 1000 ~= 250 days @ 4 meals/day)
      const records = await Attendance.find({ $or: orConditions }).sort({ attendance_date: -1 }).limit(1000).lean();

      return res.status(200).json(records);
    } else if (SUPERVISOR_ROLES.includes(userRole)) {
      const requestedRoll = (req.query && req.query.roll_number) ? String(req.query.roll_number).trim().toUpperCase() : null;
      if (!requestedRoll) {
        return res.status(400).json({ error: 'Roll number query parameter is required for supervisor student lookup.' });
      }

      const student = await Student.findOne({ roll_number: requestedRoll }).select('_id').lean();
      const query = student
        ? { $or: [{ student_id: student._id }, { roll_number: requestedRoll }] }
        : { roll_number: requestedRoll };

      const records = await Attendance.find(query).sort({ attendance_date: -1 }).limit(1000).lean();
      return res.status(200).json(records);
    }
  } catch (error) {
    console.error('Get student attendance error:', error);
    return res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/attendance/all (supports optional page/limit; safe cap 2000 for 800+ hostel capacity)
const getAllAttendance = async (req, res) => {
  try {
    const rawLimit = parseInt(req.query?.limit, 10);
    const limitNum = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(2000, rawLimit) : 2000;
    const rawPage = parseInt(req.query?.page, 10);
    const skipNum = Number.isFinite(rawPage) && rawPage > 1 ? (rawPage - 1) * limitNum : 0;

    const records = await Attendance.find()
      .sort({ attendance_date: -1 })
      .skip(skipNum)
      .limit(limitNum)
      .populate('student_id', 'name roll_number hostel_block department')
      .lean();

    const formatted = records.map(a => {
      const std = a.student_id || {};
      return {
        id: a._id,
        attendance_date: a.attendance_date,
        meal_type: a.meal_type,
        attendance_status: a.attendance_status,
        name: std.name || a.studentName || 'Student',
        roll_number: a.roll_number || std.roll_number || 'N/A',
        hostel_block: std.hostel_block || 'A',
        department: std.department || 'General'
      };
    });

    res.status(200).json(formatted);
  } catch (error) {
    console.error('Get all attendance error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

module.exports = {
  markAttendance,
  getStudentAttendance,
  getAllAttendance
};
