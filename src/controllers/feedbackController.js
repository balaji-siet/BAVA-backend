const mongoose = require('mongoose');
const Feedback = require('../models/Feedback');
const Student = require('../models/Student');
const { processAndStoreImage } = require('../utils/photoStorage');
const { getIndiaDateString } = require('../utils/dateUtils');

const DAILY_IMAGE_LIMIT = 2;

function getIstDayBounds(now = new Date()) {
  const istDateStr = getIndiaDateString(now);
  const startUtc = new Date(`${istDateStr}T00:00:00.000+05:30`);
  const endUtc = new Date(`${istDateStr}T23:59:59.999+05:30`);
  const resetsAt = new Date(endUtc.getTime() + 1).toISOString();
  return { startUtc, endUtc, resetsAt, istDateStr };
}

async function countStudentImagesToday(studentId, userRoll, now = new Date()) {
  const { startUtc, endUtc } = getIstDayBounds(now);
  const orFilters = [];
  if (studentId && mongoose.isValidObjectId(studentId)) {
    orFilters.push({ student_id: studentId });
  }
  if (userRoll) {
    orFilters.push({ roll_number: String(userRoll).trim().toUpperCase() });
  }
  if (orFilters.length === 0) return 0;

  return Feedback.countDocuments({
    $or: orFilters,
    createdAt: { $gte: startUtc, $lte: endUtc },
    $and: [
      {
        $or: [
          { photo_url: { $exists: true, $nin: ['', null] } },
          { 'photo.sizeBytes': { $gt: 0 } }
        ]
      }
    ]
  });
}

// POST /api/feedback
const submitFeedback = async (req, res) => {
  const studentId = req.userId;
  const userRole = req.userRole;
  const userRoll = req.userRoll;

  if (!studentId || !userRole) {
    return res.status(401).json({ error: 'Authentication required to submit feedback.' });
  }

  if (userRole !== 'student') {
    return res.status(403).json({ error: 'Forbidden: Only students can submit feedback.' });
  }

  const { rating, comments, meal_type, photo, photo_base64 } = req.body;

  if (rating === undefined || rating === null) {
    return res.status(400).json({ error: 'Rating is required.' });
  }

  const ratingVal = parseInt(rating, 10);
  if (isNaN(ratingVal) || ratingVal < 1 || ratingVal > 5) {
    return res.status(400).json({ error: 'Rating must be an integer between 1 and 5.' });
  }

  const normMeal = meal_type ? String(meal_type).trim().toLowerCase() : 'general';
  const validMeals = ['breakfast', 'lunch', 'snacks', 'dinner', 'general'];
  if (!validMeals.includes(normMeal)) {
    return res.status(400).json({ error: 'Invalid meal_type. Must be breakfast, lunch, snacks, dinner, or general.' });
  }

  // Process optional photo attachment (enforce 2 images / student / IST day BEFORE decoding base64)
  const rawImage = photo || photo_base64 || null;
  const hasImage = Boolean(rawImage && String(rawImage).trim());
  let imagesUsedToday = 0;
  let photoUrl = '';
  let photoDoc = undefined;
  const feedbackId = new mongoose.Types.ObjectId();
  if (hasImage) {
    imagesUsedToday = await countStudentImagesToday(studentId, userRoll);
    if (imagesUsedToday >= DAILY_IMAGE_LIMIT) {
      return res.status(429).json({
        success: false,
        code: 'DAILY_IMAGE_LIMIT_REACHED',
        message: 'You have reached your daily limit of 2 photo uploads. You can upload again after midnight IST.',
        dailyImageLimit: DAILY_IMAGE_LIMIT,
        dailyImagesUsed: imagesUsedToday,
        dailyImagesRemaining: 0
      });
    }
    const photoResult = processAndStoreImage(rawImage);
    if (!photoResult.success) {
      return res.status(photoResult.statusCode || 400).json({ error: photoResult.error });
    }
    photoUrl = `/api/feedback/${feedbackId}/photo`;
    photoDoc = {
      data: photoResult.buffer,
      contentType: photoResult.contentType,
      sizeBytes: photoResult.sizeBytes,
      uploadedAt: new Date()
    };
  }

  try {
    let student = null;
    if (mongoose.isValidObjectId(studentId)) {
      student = await Student.findById(studentId);
    }
    if (!student && userRoll) {
      student = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() });
    }

    if (!student) {
      return res.status(404).json({ error: 'Authenticated student not found.' });
    }

    // Prevent cross-account feedback submission
    if (req.body.roll_number && String(req.body.roll_number).trim().toUpperCase() !== student.roll_number.toUpperCase()) {
      return res.status(403).json({ error: 'Forbidden: Cannot submit feedback for another student.' });
    }
    if (req.body.student_id && String(req.body.student_id) !== String(student._id)) {
      return res.status(403).json({ error: 'Forbidden: Cannot submit feedback for another student.' });
    }

    const sanitizedComments = typeof comments === 'string' 
      ? comments.replace(/<[^>]*>/g, '').trim().substring(0, 1000) 
      : '';

    const today = getIndiaDateString();

    const feedback = await Feedback.create({
      _id: feedbackId,
      student_id: student._id,
      roll_number: student.roll_number,
      student_name: student.name,
      meal_type: normMeal,
      rating: ratingVal,
      comments: sanitizedComments,
      photo_url: photoUrl,
      ...(photoDoc ? { photo: photoDoc } : {}),
      date: today,
      status: 'PENDING',
      status_history: [
        {
          from_status: 'NONE',
          to_status: 'PENDING',
          supervisor_id: 'SYSTEM',
          supervisor_name: 'Initial Submission',
          remark: 'Complaint submitted by student',
          timestamp: new Date()
        }
      ]
    });

    const finalUsed = hasImage ? imagesUsedToday + 1 : await countStudentImagesToday(student._id, student.roll_number);
    const finalRemaining = Math.max(0, DAILY_IMAGE_LIMIT - finalUsed);

    res.status(201).json({ 
      message: 'Feedback submitted successfully',
      dailyImageLimit: DAILY_IMAGE_LIMIT,
      dailyImagesUsed: finalUsed,
      dailyImagesRemaining: finalRemaining,
      feedback: {
        id: feedback._id,
        rating: feedback.rating,
        comments: feedback.comments,
        photo_url: feedback.photo_url,
        hasPhoto: hasImage,
        photoUrl: hasImage ? feedback.photo_url : '',
        meal_type: feedback.meal_type,
        status: feedback.status || 'PENDING',
        resolution_remark: feedback.resolution_remark || '',
        resolved_at: feedback.resolved_at || null,
        created_at: feedback.createdAt
      }
    });
  } catch (error) {
    console.error('Submit feedback error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/feedback/my
const getMyFeedback = async (req, res) => {
  const userId = req.userId;
  const userRole = req.userRole;
  const userRoll = req.userRoll;

  if (!userId || !userRole) {
    return res.status(401).json({ error: 'Authentication required to view complaint history.' });
  }

  if (userRole !== 'student') {
    return res.status(403).json({ error: 'Forbidden: Only students can access personal complaint history.' });
  }

  try {
    let student = null;
    if (mongoose.isValidObjectId(userId)) {
      student = await Student.findById(userId).lean();
    }
    if (!student && userRoll) {
      student = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() }).lean();
    }

    const orConditions = [];
    if (student) {
      orConditions.push({ student_id: student._id });
      orConditions.push({ roll_number: student.roll_number });
    } else {
      if (mongoose.isValidObjectId(userId)) {
        orConditions.push({ student_id: userId });
      }
      if (userRoll) {
        orConditions.push({ roll_number: String(userRoll).trim().toUpperCase() });
      }
    }

    if (orConditions.length === 0) {
      return res.status(404).json({ error: 'Authenticated student identity could not be resolved.' });
    }

    const feedbackList = await Feedback.find({ $or: orConditions })
      .select('-photo.data')
      .sort({ createdAt: -1 })
      .lean();

    const formatted = feedbackList.map(f => {
      const hasPhoto = Boolean((f.photo && f.photo.sizeBytes > 0) || f.photo_url);
      const photoUrl = f.photo_url || (hasPhoto ? `/api/feedback/${f._id}/photo` : '');
      return {
        id: f._id,
        rating: f.rating,
        comments: f.comments || '',
        photo_url: photoUrl,
        hasPhoto,
        photoUrl,
        meal_type: f.meal_type || 'General',
        date: f.date,
        status: f.status || 'PENDING',
        resolution_remark: f.resolution_remark || '',
        resolved_at: f.resolved_at || null,
        resolved_by: f.resolved_by?.name || '',
        status_history: f.status_history || [],
        created_at: f.createdAt,
        updated_at: f.updatedAt
      };
    });

    res.status(200).json(formatted);
  } catch (error) {
    console.error('Get my feedback error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/feedback
const getAllFeedback = async (req, res) => {
  try {
    const { status, meal_type, date, limit = 100 } = req.query || {};

    const query = {};

    // 1. Status Filter (with legacy PENDING fallback)
    if (status && String(status).trim().toLowerCase() !== 'all') {
      const normStatus = String(status).trim().toUpperCase();
      if (normStatus === 'PENDING') {
        query.$or = [
          { status: 'PENDING' },
          { status: { $exists: false } },
          { status: null },
          { status: '' }
        ];
      } else {
        query.status = normStatus;
      }
    }

    // 2. Meal Type Filter
    if (meal_type && String(meal_type).trim().toLowerCase() !== 'all') {
      query.meal_type = String(meal_type).trim().toLowerCase();
    }

    // 3. Date Filter
    if (date && typeof date === 'string' && date.trim()) {
      query.date = date.trim();
    }

    const maxLimit = Math.min(parseInt(limit, 10) || 100, 200);

    const feedbackList = await Feedback.find(query)
      .select('-photo.data')
      .sort({ createdAt: -1 })
      .limit(maxLimit)
      .populate('student_id', 'name roll_number hostel_block department')
      .lean();

    const formatted = feedbackList.map(f => {
      const std = f.student_id || {};
      const hasPhoto = Boolean((f.photo && f.photo.sizeBytes > 0) || f.photo_url);
      const photoUrl = f.photo_url || (hasPhoto ? `/api/feedback/${f._id}/photo` : '');
      return {
        id: f._id,
        rating: f.rating,
        comments: f.comments || '',
        photo_url: photoUrl,
        hasPhoto,
        photoUrl,
        meal_type: f.meal_type || 'General',
        date: f.date,
        status: f.status || 'PENDING',
        resolution_remark: f.resolution_remark || '',
        resolved_at: f.resolved_at || null,
        resolved_by: f.resolved_by || { supervisor_id: '', name: '' },
        status_history: f.status_history || [],
        created_at: f.createdAt,
        updated_at: f.updatedAt,
        name: f.student_name || std.name || 'Student',
        roll_number: f.roll_number || std.roll_number || 'N/A',
        hostel_block: std.hostel_block || 'A',
        department: std.department || 'General'
      };
    });

    res.status(200).json(formatted);
  } catch (error) {
    console.error('Get all feedback error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/feedback/counts
const getComplaintCounts = async (req, res) => {
  try {
    const counts = await Feedback.aggregate([
      {
        $group: {
          _id: {
            $ifNull: ['$status', 'PENDING']
          },
          count: { $sum: 1 }
        }
      }
    ]);

    const countMap = {
      TOTAL: 0,
      PENDING: 0,
      IN_PROGRESS: 0,
      RESOLVED: 0,
      REJECTED: 0
    };

    counts.forEach(c => {
      const st = String(c._id || 'PENDING').toUpperCase();
      if (countMap[st] !== undefined) {
        countMap[st] = c.count;
      }
      countMap.TOTAL += c.count;
    });

    res.status(200).json(countMap);
  } catch (error) {
    console.error('Get complaint counts error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// PATCH /api/feedback/:id/status
const updateComplaintStatus = async (req, res) => {
  const { id } = req.params;
  const userRole = req.userRole;
  const supervisorRoll = req.userRoll || String(req.userId) || 'SUPERVISOR';
  const supervisorName = req.userName || 'Supervisor';

  if (!userRole || (userRole !== 'supervisor' && userRole !== 'admin' && userRole !== 'manager')) {
    return res.status(403).json({ error: 'Forbidden: Only authorized supervisors can update complaint status.' });
  }

  if (!id || !mongoose.isValidObjectId(id)) {
    return res.status(400).json({ error: 'Invalid complaint ID.' });
  }

  const { status, remark, resolution_remark } = req.body || {};

  if (!status) {
    return res.status(400).json({ error: 'Status is required.' });
  }

  const targetStatus = String(status).trim().toUpperCase();
  const validStatuses = ['PENDING', 'IN_PROGRESS', 'RESOLVED', 'REJECTED'];
  if (!validStatuses.includes(targetStatus)) {
    return res.status(400).json({
      error: `Invalid status: '${status}'. Allowed statuses are: ${validStatuses.join(', ')}.`
    });
  }

  const rawRemark = remark !== undefined ? remark : resolution_remark;
  const cleanRemark = typeof rawRemark === 'string'
    ? rawRemark.replace(/<[^>]*>/g, '').trim()
    : '';

  // Mandatory remark validation
  if (targetStatus === 'RESOLVED' && !cleanRemark) {
    return res.status(400).json({ error: 'Resolution remark is mandatory when resolving a complaint.' });
  }
  if (targetStatus === 'REJECTED' && !cleanRemark) {
    return res.status(400).json({ error: 'Rejection explanation is mandatory when rejecting a complaint.' });
  }

  try {
    const complaint = await Feedback.findById(id);
    if (!complaint) {
      return res.status(404).json({ error: 'Complaint not found.' });
    }

    const currentStatus = complaint.status || 'PENDING';

    if (currentStatus === targetStatus) {
      return res.status(400).json({
        error: `Complaint is already in ${targetStatus} status.`
      });
    }

    // State transition rules:
    // PENDING -> IN_PROGRESS, RESOLVED, REJECTED
    // IN_PROGRESS -> RESOLVED, REJECTED
    // RESOLVED -> terminal
    // REJECTED -> terminal
    const allowedTransitions = {
      PENDING: ['IN_PROGRESS', 'RESOLVED', 'REJECTED'],
      IN_PROGRESS: ['RESOLVED', 'REJECTED'],
      RESOLVED: [],
      REJECTED: []
    };

    const permitted = allowedTransitions[currentStatus] || [];
    if (!permitted.includes(targetStatus)) {
      return res.status(400).json({
        error: `Invalid status transition from ${currentStatus} to ${targetStatus}.`
      });
    }

    // Atomic update with status history appending
    const historyEntry = {
      from_status: currentStatus,
      to_status: targetStatus,
      supervisor_id: supervisorRoll,
      supervisor_name: supervisorName,
      remark: cleanRemark || (targetStatus === 'IN_PROGRESS' ? 'Investigation initiated by supervisor' : ''),
      timestamp: new Date()
    };

    const updateFields = {
      status: targetStatus,
      resolution_remark: cleanRemark,
      resolved_at: (targetStatus === 'RESOLVED' || targetStatus === 'REJECTED') ? new Date() : null,
      'resolved_by.supervisor_id': supervisorRoll,
      'resolved_by.name': supervisorName
    };

    // Concurrency safe conditional update
    const updatedComplaint = await Feedback.findOneAndUpdate(
      {
        _id: complaint._id,
        $or: [
          { status: currentStatus },
          ...(currentStatus === 'PENDING' ? [{ status: { $exists: false } }, { status: null }] : [])
        ]
      },
      {
        $set: updateFields,
        $push: { status_history: historyEntry }
      },
      { returnDocument: 'after' }
    );

    if (!updatedComplaint) {
      return res.status(409).json({
        error: 'Conflict: Complaint status was modified concurrently by another supervisor. Please refresh.'
      });
    }

    // Asynchronous non-blocking push notification
    const { dispatchComplaintNotification } = require('../services/notificationService');
    dispatchComplaintNotification(updatedComplaint, targetStatus, cleanRemark, supervisorName).catch(err => {
      console.warn('[Notification] Failed to send complaint push notification:', err.message || err);
    });

    return res.status(200).json({
      message: `Complaint marked as ${targetStatus} successfully`,
      complaint: {
        id: updatedComplaint._id,
        status: updatedComplaint.status,
        resolution_remark: updatedComplaint.resolution_remark,
        resolved_at: updatedComplaint.resolved_at,
        resolved_by: updatedComplaint.resolved_by,
        status_history: updatedComplaint.status_history,
        updated_at: updatedComplaint.updatedAt
      }
    });
  } catch (error) {
    console.error('Update complaint status error:', error);
    return res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/feedback/summary
const getFeedbackSummary = async (req, res) => {
  try {
    const aggregate = await Feedback.aggregate([
      {
        $group: {
          _id: null,
          averageRating: { $avg: '$rating' },
          totalFeedback: { $sum: 1 }
        }
      }
    ]);

    if (!aggregate || aggregate.length === 0) {
      return res.status(200).json({
        averageRating: 0,
        totalFeedback: 0
      });
    }

    const { averageRating, totalFeedback } = aggregate[0];
    res.status(200).json({
      averageRating: Math.round((averageRating || 0) * 10) / 10,
      totalFeedback: totalFeedback || 0
    });
  } catch (error) {
    console.error('Get feedback summary error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/ratings/today
const getTodayRatings = async (req, res) => {
  const userId = req.userId;
  const userRole = req.userRole;
  const userRoll = req.userRoll;

  if (!userId || !userRole) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const today = getIndiaDateString();

  try {
    if (userRole === 'student') {
      let student = null;
      if (mongoose.isValidObjectId(userId)) {
        student = await Student.findById(userId);
      }
      if (!student && userRoll) {
        student = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() });
      }

      const orConditions = [];
      if (student) {
        orConditions.push({ student_id: student._id, date: today });
        orConditions.push({ roll_number: student.roll_number, date: today });
      } else {
        if (mongoose.isValidObjectId(userId)) {
          orConditions.push({ student_id: userId, date: today });
        }
        if (userRoll) {
          orConditions.push({ roll_number: String(userRoll).trim().toUpperCase(), date: today });
        }
      }

      if (orConditions.length === 0) {
        return res.status(404).json({ error: 'Authenticated student identity could not be resolved.' });
      }

      // Prevent cross-account reads
      const requestedRoll = (req.query && req.query.roll_number) ? String((req.query && req.query.roll_number)).trim().toUpperCase() : null;
      const effectiveRoll = student ? student.roll_number.toUpperCase() : (userRoll ? String(userRoll).trim().toUpperCase() : null);
      if (requestedRoll && effectiveRoll && requestedRoll !== effectiveRoll) {
        return res.status(403).json({ error: 'Forbidden: Cannot view ratings of another student.' });
      }

      const ratings = await Feedback.find({ $or: orConditions }).select('-photo.data').sort({ createdAt: -1 }).lean();

      return res.status(200).json(ratings);
    } else if (userRole === 'supervisor' || userRole === 'admin' || userRole === 'manager') {
      if ((req.query && req.query.roll_number)) {
        const targetRoll = String((req.query && req.query.roll_number)).trim().toUpperCase();
        const ratings = await Feedback.find({ roll_number: targetRoll, date: today }).select('-photo.data').sort({ createdAt: -1 }).lean();
        return res.status(200).json(ratings);
      }
      return res.status(400).json({ error: 'Roll number query parameter is required for supervisor student rating query.' });
    } else {
      return res.status(403).json({ error: 'Forbidden: Unsupported user role.' });
    }
  } catch (error) {
    console.error('Get today ratings error:', error);
    res.status(500).json({ error: 'Database connection failed' });
  }
};

// GET /api/feedback/image-quota
const getImageQuota = async (req, res) => {
  try {
    if (!req.userId || req.userRole !== 'student') {
      return res.status(403).json({ error: 'Forbidden: Only students have a daily image quota.' });
    }
    const { resetsAt } = getIstDayBounds();
    const dailyImagesUsed = await countStudentImagesToday(req.userId, req.userRoll);
    const dailyImagesRemaining = Math.max(0, DAILY_IMAGE_LIMIT - dailyImagesUsed);
    return res.status(200).json({
      dailyImageLimit: DAILY_IMAGE_LIMIT,
      dailyImagesUsed,
      dailyImagesRemaining,
      resetsAt
    });
  } catch (error) {
    console.error('Get image quota error:', error.message);
    return res.status(500).json({ error: 'Failed to load image quota.' });
  }
};

// GET /api/feedback/:id/photo
const getFeedbackPhoto = async (req, res) => {
  try {
    if (!req.userId || !req.userRole) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const { id } = req.params;
    if (!id || !mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid feedback ID.' });
    }

    const doc = await Feedback.findById(id)
      .select('+photo.data photo.contentType photo.sizeBytes student_id roll_number photo_url')
      .lean();
    if (!doc) {
      return res.status(404).json({ error: 'Feedback not found.' });
    }

    const role = String(req.userRole || '').toLowerCase();
    if (role === 'student') {
      const sameId = doc.student_id && String(doc.student_id) === String(req.userId);
      const sameRoll = doc.roll_number && req.userRoll && doc.roll_number.toUpperCase() === String(req.userRoll).trim().toUpperCase();
      if (!sameId && !sameRoll) {
        return res.status(403).json({ error: 'Forbidden: Cannot access another student\'s feedback photo.' });
      }
    }

    if (doc.photo && doc.photo.data) {
      const buf = Buffer.isBuffer(doc.photo.data)
        ? doc.photo.data
        : (doc.photo.data.buffer ? Buffer.from(doc.photo.data.buffer) : Buffer.from(doc.photo.data));
      res.set('Content-Type', doc.photo.contentType || 'image/jpeg');
      res.set('Cache-Control', 'private, max-age=86400');
      return res.status(200).send(buf);
    }

    // Legacy data URI fallback
    if (typeof doc.photo_url === 'string' && doc.photo_url.startsWith('data:')) {
      const match = doc.photo_url.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        res.set('Content-Type', match[1]);
        res.set('Cache-Control', 'private, max-age=86400');
        return res.status(200).send(Buffer.from(match[2], 'base64'));
      }
    }

    return res.status(404).json({ error: 'No photo attached to this feedback.' });
  } catch (error) {
    console.error('Get feedback photo error:', error.message);
    return res.status(500).json({ error: 'Failed to retrieve feedback photo.' });
  }
};

module.exports = {
  submitFeedback,
  getMyFeedback,
  getAllFeedback,
  getFeedbackSummary,
  getComplaintCounts,
  getTodayRatings,
  updateComplaintStatus,
  getImageQuota,
  getFeedbackPhoto,
  DAILY_IMAGE_LIMIT,
  getIstDayBounds,
  countStudentImagesToday
};
