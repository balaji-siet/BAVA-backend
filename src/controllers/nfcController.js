const Student = require('../models/Student');
const Attendance = require('../models/Attendance');
const Reservation = require('../models/Reservation');
const { getIndiaDateString } = require('../utils/dateUtils');

function getSimulatedDateStr() {
  const now = new Date();
  const offsetHrs = parseInt(process.env.DEBUG_TIME_OFFSET_HRS || '0', 10);
  if (offsetHrs !== 0) {
    now.setHours(now.getHours() + offsetHrs);
  }
  return getIndiaDateString(now);
}

function detectMealType() {
  const now = new Date();
  const offsetHrs = parseInt(process.env.DEBUG_TIME_OFFSET_HRS || '0', 10);
  if (offsetHrs !== 0) {
    now.setHours(now.getHours() + offsetHrs);
  }
  const hour = now.getHours();
  if (hour >= 6 && hour < 11) {
    return 'breakfast';
  } else if (hour >= 11 && hour < 16) {
    return 'lunch';
  } else if (hour >= 16 && hour < 19) {
    return 'snacks';
  } else {
    return 'dinner';
  }
}

// POST /api/nfc/scan
const scanNfc = async (req, res) => {
  const deviceKey = req.headers['x-nfc-device-key'];
  const expectedSecret = process.env.NFC_DEVICE_SECRET;

  if (!expectedSecret) {
    return res.status(503).json({ error: 'NFC device authentication is not configured on the server.' });
  }
  if (!deviceKey || deviceKey !== expectedSecret) {
    return res.status(403).json({ error: 'Access denied. Invalid NFC Device Key.' });
  }

  const { nfc_uid, roll_number } = req.body;
  if (!nfc_uid && !roll_number) {
    return res.status(400).json({ error: 'nfc_uid or roll_number is required' });
  }

  try {
    let student = null;
    if (nfc_uid) {
      student = await Student.findOne({ nfc_card_id: nfc_uid });
    }
    if (!student && roll_number) {
      student = await Student.findOne({ roll_number });
    }

    if (!student) {
      return res.status(404).json({ error: 'Invalid NFC UID/Roll Number. Student not found.' });
    }

    const today = getSimulatedDateStr();
    const mealType = detectMealType();
    const entryTime = new Date().toTimeString().split(' ')[0];

    // Check if attendance already marked
    const existing = await Attendance.findOne({
      roll_number: student.roll_number,
      attendance_date: today,
      meal_type: mealType
    });

    if (existing) {
      return res.status(400).json({ 
        error: 'Attendance already marked for this meal.',
        student_name: student.name,
        roll_number: student.roll_number
      });
    }

    const attendanceRecord = await Attendance.create({
      student_id: student._id,
      roll_number: student.roll_number,
      meal_type: mealType,
      attendance_date: today,
      attendance_status: 'present',
      verification_method: 'nfc'
    });

    // Award points
    let pointsAwarded = 5;
    const resCheck = await Reservation.findOne({
      roll_number: student.roll_number,
      reservation_date: today
    });

    if (resCheck && resCheck[mealType]) {
      pointsAwarded = 10;
    }

    student.points = (student.points || 0) + pointsAwarded;
    await student.save();

    const io = req.app.get('io');
    if (io) {
      io.to('supervisors').emit('nfc:attendance_update', {
        student_name: student.name,
        roll_number: student.roll_number,
        department: student.department,
        hostel_block: student.hostel_block,
        meal_type: mealType,
        entry_time: entryTime,
        date: today
      });
    }

    res.status(200).json({
      success: true,
      student_name: student.name,
      roll_number: student.roll_number,
      entry_time: entryTime,
      meal_type: mealType,
      recordId: attendanceRecord._id
    });
  } catch (error) {
    console.error('NFC scan verification error:', error);
    res.status(500).json({ error: 'Database error processing NFC scan.' });
  }
};

// GET /api/nfc/attendance/me
const getStudentAttendance = async (req, res) => {
  const studentId = req.userId;
  const userRoll = req.userRoll;
  const userRole = req.userRole;

  if (!studentId || !userRole) {
    return res.status(401).json({ error: "Authentication and verified role claim required." });
  }

  if (userRole !== "student") {
    return res.status(403).json({ error: "Forbidden: Student access only." });
  }

  const today = getSimulatedDateStr();

  try {
    let student = null;
    const mongoose = require("mongoose");
    if (mongoose.isValidObjectId(studentId)) {
      student = await Student.findById(studentId);
    }
    if (!student && userRoll) {
      student = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() });
    }

    if (!student) {
      return res.status(404).json({ error: "Authenticated student record not found." });
    }

    if (req.query && req.query.roll_number) {
      const requestedRoll = String(req.query.roll_number).trim().toUpperCase();
      if (requestedRoll !== student.roll_number.toUpperCase()) {
        return res.status(403).json({ error: "Forbidden: Cannot access attendance records of another student." });
      }
    }

    const rollNumber = student.roll_number.toUpperCase();

    const todayAtt = await Attendance.findOne({
      $or: [{ student_id: student._id }, { roll_number: rollNumber }],
      attendance_date: today
    });

    const history = await Attendance.find({
      $or: [{ student_id: studentId }, { roll_number: rollNumber }]
    }).sort({ attendance_date: -1 }).limit(30);

    const totalReserved = await Reservation.countDocuments({
      $or: [{ student_id: studentId }, { roll_number: rollNumber }]
    });

    const totalAttended = await Attendance.countDocuments({
      $or: [{ student_id: studentId }, { roll_number: rollNumber }],
      attendance_status: 'present'
    });

    const percentage = totalReserved > 0 ? Math.round((totalAttended / totalReserved) * 100) : 100;

    res.status(200).json({
      today_status: todayAtt ? 'Present' : 'Absent',
      entry_time: todayAtt ? todayAtt.createdAt : null,
      meal_type: todayAtt ? todayAtt.meal_type : null,
      history: history.map(h => ({
        date: h.attendance_date,
        meal_type: h.meal_type,
        entry_time: h.createdAt,
        status: h.attendance_status
      })),
      attendance_percentage: percentage
    });
  } catch (error) {
    console.error('Fetch student attendance error:', error);
    res.status(500).json({ error: 'Database error fetching attendance.' });
  }
};

// GET /api/nfc/attendance/student/:rollNumber
const getStudentAttendanceByRollNumber = async (req, res) => {
  const { rollNumber } = req.params;
  const today = getSimulatedDateStr();

  try {
    const student = await Student.findOne({ roll_number: rollNumber });

    const todayAtt = await Attendance.findOne({
      roll_number: rollNumber,
      attendance_date: today
    });

    const history = await Attendance.find({ roll_number: rollNumber })
      .sort({ attendance_date: -1 })
      .limit(30);

    const totalReserved = await Reservation.countDocuments({ roll_number: rollNumber });
    const totalAttended = await Attendance.countDocuments({ roll_number: rollNumber, attendance_status: 'present' });
    const percentage = totalReserved > 0 ? Math.round((totalAttended / totalReserved) * 100) : 100;

    res.status(200).json({
      student_name: student ? student.name : 'Student',
      today_status: todayAtt ? 'Present' : 'Absent',
      entry_time: todayAtt ? todayAtt.createdAt : null,
      meal_type: todayAtt ? todayAtt.meal_type : null,
      history: history.map(h => ({
        date: h.attendance_date,
        meal_type: h.meal_type,
        entry_time: h.createdAt,
        status: h.attendance_status
      })),
      attendance_percentage: percentage
    });
  } catch (error) {
    console.error('Fetch student attendance by roll error:', error);
    res.status(500).json({ error: 'Database error fetching attendance.' });
  }
};

// GET /api/nfc/attendance/today
const getTodayNfcAttendance = async (req, res) => {
  const today = req.query.date || getSimulatedDateStr();

  try {
    const studentsCount = await Student.countDocuments({ status: 'active' });
    const [reservedCount, bCount, lCount, sCount, dCount] = await Promise.all([
      Reservation.countDocuments({ reservation_date: today }),
      Reservation.countDocuments({ reservation_date: today, breakfast: true }),
      Reservation.countDocuments({ reservation_date: today, lunch: true }),
      Reservation.countDocuments({ reservation_date: today, snacks: true }),
      Reservation.countDocuments({ reservation_date: today, dinner: true })
    ]);
    const attendedCount = await Attendance.countDocuments({ attendance_date: today, attendance_status: 'present' });
    const notAttendedCount = Math.max(0, reservedCount - attendedCount);
    const attendancePercentage = reservedCount > 0 ? Math.round((attendedCount / reservedCount) * 100) : 0;

    res.status(200).json({
      total_students: studentsCount,
      total_reserved: reservedCount,
      actual_attendance: attendedCount,
      not_attended: notAttendedCount,
      attendance_percentage: attendancePercentage,
      breakfast_count: bCount,
      lunch_count: lCount,
      snacks_count: sCount,
      dinner_count: dCount
    });
  } catch (error) {
    console.error('Fetch today dashboard stats error:', error);
    res.status(500).json({ error: 'Database error fetching dashboard stats.' });
  }
};

// GET /api/nfc/non-attending
const getNonAttendingStudents = async (req, res) => {
  const date = req.query.date || getSimulatedDateStr();
  const mealType = req.query.meal_type || 'lunch';

  try {
    const [reservations, attended] = await Promise.all([
      Reservation.find({ reservation_date: date, [mealType]: true }).select('roll_number').lean(),
      Attendance.find({ attendance_date: date, meal_type: mealType }).select('roll_number').lean(),
    ]);
    const attendedRolls = new Set(attended.map(a => a.roll_number));
    const missingRolls = reservations.filter(r => !attendedRolls.has(r.roll_number)).map(r => r.roll_number);
    const students = missingRolls.length > 0
      ? await Student.find({ roll_number: { $in: missingRolls } }).select('name roll_number department hostel_block').lean()
      : [];
    const studentMap = new Map(students.map(s => [s.roll_number, s]));

    const nonAttending = missingRolls.map(roll => {
      const std = studentMap.get(roll);
      return {
        student_name: std ? std.name : 'Student',
        roll_number: roll,
        department: std ? std.department : 'N/A',
        hostel_block: std ? std.hostel_block : 'A'
      };
    });

    res.status(200).json(nonAttending);
  } catch (error) {
    console.error('Fetch non-attending students error:', error);
    res.status(500).json({ error: 'Database error fetching non-attending list.' });
  }
};

// GET /api/nfc/reports
const getAttendanceReports = async (req, res) => {
  const mode = req.query.mode || 'daily';
  const today = getSimulatedDateStr();

  try {
    if (mode === 'daily') {
      const totalCount = await Student.countDocuments({ status: 'active' });
      const presentCount = await Attendance.countDocuments({ attendance_date: today, attendance_status: 'present' });
      const reservedCount = await Reservation.countDocuments({ reservation_date: today });
      const absentCount = Math.max(0, reservedCount - presentCount);
      const percentage = reservedCount > 0 ? Math.round((presentCount / reservedCount) * 100) : 0;

      return res.status(200).json({
        total_students: totalCount,
        present_students: presentCount,
        absent_students: absentCount,
        attendance_percentage: percentage
      });
    }

    const reports = await Attendance.aggregate([
      { $match: { attendance_status: 'present' } },
      { $group: { _id: '$attendance_date', present_count: { $sum: 1 } } },
      { $sort: { _id: -1 } },
      { $limit: mode === 'weekly' ? 7 : 30 }
    ]);

    const formatted = reports.map(r => ({
      date: r._id,
      present_count: r.present_count
    }));

    res.status(200).json(formatted);
  } catch (error) {
    console.error('Fetch attendance reports error:', error);
    res.status(500).json({ error: 'Database error generating reports.' });
  }
};

// GET /api/nfc/waste-analytics
const getWasteAnalytics = async (req, res) => {
  const today = getSimulatedDateStr();
  try {
    const [bRes, lRes, sRes, dRes, actual] = await Promise.all([
      Reservation.countDocuments({ reservation_date: today, breakfast: true }),
      Reservation.countDocuments({ reservation_date: today, lunch: true }),
      Reservation.countDocuments({ reservation_date: today, snacks: true }),
      Reservation.countDocuments({ reservation_date: today, dinner: true }),
      Attendance.countDocuments({ attendance_date: today, attendance_status: 'present' })
    ]);
    const reserved = bRes + lRes + sRes + dRes;
    const missed = Math.max(0, reserved - actual);
    const wastePercent = reserved > 0 ? Math.round((missed / reserved) * 100) : 0;
    const accuracy = reserved > 0 ? Math.round((actual / reserved) * 100) : 100;

    res.status(200).json({
      food_waste_percentage: wastePercent,
      missed_meals: missed,
      attendance_accuracy: accuracy,
      reserved_count: reserved,
      actual_attendance: actual
    });
  } catch (error) {
    console.error('Fetch waste analytics error:', error);
    res.status(500).json({ error: 'Database error fetching waste stats.' });
  }
};

// GET /api/nfc/dashboard-analytics
const getDashboardAnalytics = async (req, res) => {
  try {
    const trend = await Attendance.aggregate([
      { $match: { attendance_status: 'present' } },
      { $group: { _id: '$attendance_date', count: { $sum: 1 } } },
      { $sort: { _id: -1 } },
      { $limit: 7 }
    ]);

    const mealWise = await Attendance.aggregate([
      { $group: { _id: '$meal_type', count: { $sum: 1 } } }
    ]);

    res.status(200).json({
      attendance_trend: trend.map(t => ({ date: t._id, count: t.count })),
      reservation_vs_actual: [],
      meal_wise: mealWise.map(m => ({ meal_type: m._id, count: m.count }))
    });
  } catch (error) {
    console.error('Fetch dashboard analytics error:', error);
    res.status(500).json({ error: 'Database error fetching dashboard charts.' });
  }
};

// CSV Formula Injection Sanitizer
function sanitizeCsvCell(value) {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  // Protect against CSV formula execution in Excel/LibreOffice
  // If the cell begins with =, +, -, @, tab, or carriage return, prefix with single quote
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  // Escape double quotes by doubling them
  str = str.replace(/"/g, '""');
  return `"${str}"`;
}

// GET /api/nfc/reports/export
const exportReport = async (req, res) => {
  try {
    const { startDate, endDate, date, mode } = req.query;
    const query = {};
    const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

    const isValidCalDate = (str) => {
      if (!DATE_PATTERN.test(str)) return false;
      const [y, m, d] = str.split('-').map(Number);
      const dt = new Date(Date.UTC(y, m - 1, d));
      return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
    };

    if (date) {
      const cleanDate = String(date).trim();
      if (!isValidCalDate(cleanDate)) {
        return res.status(400).json({ error: 'Invalid date format or invalid calendar day. Expected valid YYYY-MM-DD.' });
      }
      query.attendance_date = cleanDate;
    } else if (startDate && endDate) {
      const cleanStart = String(startDate).trim();
      const cleanEnd = String(endDate).trim();
      if (!isValidCalDate(cleanStart) || !isValidCalDate(cleanEnd)) {
        return res.status(400).json({ error: 'Invalid startDate or endDate format. Expected valid YYYY-MM-DD.' });
      }
      if (cleanStart > cleanEnd) {
        return res.status(400).json({ error: 'startDate cannot be after endDate.' });
      }
      query.attendance_date = { $gte: cleanStart, $lte: cleanEnd };
    } else if (startDate) {
      const cleanStart = String(startDate).trim();
      if (!isValidCalDate(cleanStart)) {
        return res.status(400).json({ error: 'Invalid startDate format. Expected valid YYYY-MM-DD.' });
      }
      query.attendance_date = { $gte: cleanStart };
    } else if (mode) {
      const cleanMode = String(mode).toLowerCase().trim();
      if (!['daily', 'weekly', 'monthly'].includes(cleanMode)) {
        return res.status(400).json({ error: 'Invalid mode. Supported modes are: daily, weekly, monthly.' });
      }
      if (cleanMode === 'daily') {
        query.attendance_date = getSimulatedDateStr();
      } else if (cleanMode === 'weekly') {
        const today = getSimulatedDateStr();
        const pastWeek = new Date();
        pastWeek.setDate(pastWeek.getDate() - 7);
        query.attendance_date = { $gte: getIndiaDateString(pastWeek), $lte: today };
      } else if (cleanMode === 'monthly') {
        const today = getSimulatedDateStr();
        const pastMonth = new Date();
        pastMonth.setDate(pastMonth.getDate() - 30);
        query.attendance_date = { $gte: getIndiaDateString(pastMonth), $lte: today };
      }
    }

    const attendance = await Attendance.find(query)
      .sort({ attendance_date: -1, createdAt: -1 })
      .populate('student_id', 'name roll_number department hostel_block')
      .lean();

    // UTF-8 BOM (\uFEFF) for Microsoft Excel & UTF-8 recognition
    let csvContent = '\uFEFFDate,Student Name,Roll Number,Department,Hostel Block,Meal Type,Entry Time\n';

    for (const a of attendance) {
      const std = a.student_id || {};
      const attDate = sanitizeCsvCell(a.attendance_date);
      const name = sanitizeCsvCell(std.name || a.roll_number || 'Student');
      const roll = sanitizeCsvCell(a.roll_number || std.roll_number || 'N/A');
      const dept = sanitizeCsvCell(std.department || 'General');
      const block = sanitizeCsvCell(std.hostel_block || 'A');
      const meal = sanitizeCsvCell(a.meal_type || 'N/A');
      const entryTime = sanitizeCsvCell(a.createdAt ? new Date(a.createdAt).toISOString() : a.attendance_date);

      csvContent += `${attDate},${name},${roll},${dept},${block},${meal},${entryTime}\n`;
    }

    const rawTag = date || (startDate && endDate ? `${startDate}_to_${endDate}` : mode || 'all');
    // Sanitize filename components: strictly allow alphanumeric, underscores, hyphens
    const safeTag = String(rawTag).replace(/[^a-zA-Z0-9_\-]/g, '_');
    const safeToday = String(getSimulatedDateStr()).replace(/[^0-9\-]/g, '');
    const filename = `mess_attendance_report_${safeTag}_${safeToday}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (error) {
    console.error('Export report error:', error);
    res.status(500).json({ error: 'Database error generating export.' });
  }
};

module.exports = {
  sanitizeCsvCell,
  scanNfc,
  getStudentAttendance,
  getStudentAttendanceByRollNumber,
  getTodayNfcAttendance,
  getNonAttendingStudents,
  getAttendanceReports,
  getWasteAnalytics,
  getDashboardAnalytics,
  exportReport
};
