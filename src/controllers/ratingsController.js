const mongoose = require('mongoose');
const Feedback = require('../models/Feedback');
const Student = require('../models/Student');
const { getIndiaDateString } = require('../utils/dateUtils');

// Submit or update a food rating for today
const saveRating = async (req, res) => {
  const userId = req.userId;
  const userRole = req.userRole;
  const userRoll = req.userRoll;

  if (!userId || !userRole) {
    return res.status(401).json({ error: 'Authentication required to submit rating.' });
  }

  if (userRole !== 'student') {
    return res.status(403).json({ error: 'Forbidden: Only students can submit meal ratings.' });
  }

  const { meal_type, rating, comment } = req.body;
  
  if (typeof meal_type !== 'string' || (comment !== undefined && typeof comment !== 'string')) {
    return res.status(400).json({ error: 'Invalid input parameter types.' });
  }

  if (!meal_type || rating === undefined) {
    return res.status(400).json({ error: 'meal_type and rating are required.' });
  }

  const normMeal = meal_type.trim().toLowerCase();
  const validMeals = ['breakfast', 'lunch', 'snacks', 'dinner'];
  if (!validMeals.includes(normMeal)) {
    return res.status(400).json({ error: 'Invalid meal_type. Must be breakfast, lunch, snacks, or dinner.' });
  }

  const ratingVal = parseInt(rating, 10);
  if (isNaN(ratingVal) || ratingVal < 1 || ratingVal > 5) {
    return res.status(400).json({ error: 'Rating must be an integer between 1 and 5.' });
  }

  try {
    let student = null;
    if (mongoose.isValidObjectId(userId)) {
      student = await Student.findById(userId);
    }
    if (!student && userRoll) {
      student = await Student.findOne({ roll_number: String(userRoll).trim().toUpperCase() });
    }

    if (!student) {
      // Reject unresolved identities - never write UNKNOWN ratings
      return res.status(404).json({ error: 'Authenticated student not found.' });
    }

    // Prevent cross-account rating submission
    if (req.body.roll_number && String(req.body.roll_number).trim().toUpperCase() !== student.roll_number.toUpperCase()) {
      return res.status(403).json({ error: 'Forbidden: Cannot submit rating for another student.' });
    }
    if (req.body.student_id && String(req.body.student_id) !== String(student._id)) {
      return res.status(403).json({ error: 'Forbidden: Cannot submit rating for another student.' });
    }

    const sanitizedComment = comment ? comment.replace(/<[^>]*>/g, '').trim().substring(0, 1000) : '';
    const today = getIndiaDateString();

    const ratingDoc = await Feedback.findOneAndUpdate(
      {
        $or: [
          { student_id: student._id, date: today, meal_type: normMeal },
          { roll_number: student.roll_number, date: today, meal_type: normMeal }
        ]
      },
      {
        student_id: student._id,
        roll_number: student.roll_number,
        student_name: student.name,
        meal_type: normMeal,
        rating: ratingVal,
        comments: sanitizedComment,
        date: today
      },
      { upsert: true, new: true, returnDocument: 'after' }
    );

    res.status(200).json({ message: 'Rating saved successfully', rating: ratingDoc });
  } catch (error) {
    console.error('Save rating error:', error);
    res.status(500).json({ error: 'Database error saving food rating.' });
  }
};

// Get current student's ratings for today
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

      // Prevent cross-account rating reads
      const requestedRoll = (req.query && req.query.roll_number) ? String((req.query && req.query.roll_number)).trim().toUpperCase() : null;
      const effectiveRoll = student ? student.roll_number.toUpperCase() : (userRoll ? String(userRoll).trim().toUpperCase() : null);
      if (requestedRoll && effectiveRoll && requestedRoll !== effectiveRoll) {
        return res.status(403).json({ error: 'Forbidden: Cannot view ratings of another student.' });
      }

      // Strictly query authenticated student's ratings; never fall back to all records
      const ratings = await Feedback.find({ $or: orConditions }).select('meal_type rating comments').lean();

      const formatted = ratings.map(r => ({
        meal_type: r.meal_type,
        rating: r.rating,
        comment: r.comments
      }));

      return res.status(200).json(formatted);
    } else if (userRole === 'supervisor' || userRole === 'admin' || userRole === 'manager') {
      if ((req.query && req.query.roll_number)) {
        const targetRoll = String((req.query && req.query.roll_number)).trim().toUpperCase();
        const ratings = await Feedback.find({ roll_number: targetRoll, date: today }).select('meal_type rating comments student_name roll_number').lean();
        const formatted = ratings.map(r => ({
          meal_type: r.meal_type,
          rating: r.rating,
          comment: r.comments,
          student_name: r.student_name,
          roll_number: r.roll_number
        }));
        return res.status(200).json(formatted);
      }
      return res.status(400).json({ error: 'Roll number query parameter is required for supervisor student rating query.' });
    } else {
      return res.status(403).json({ error: 'Forbidden: Unsupported user role.' });
    }
  } catch (error) {
    console.error('Fetch today ratings error:', error);
    res.status(500).json({ error: "Database error fetching today's ratings." });
  }
};

// Get ratings analytics for supervisor
const getRatingAnalytics = async (req, res) => {
  try {
    const summary = await Feedback.aggregate([
      {
        $group: {
          _id: '$meal_type',
          average_rating: { $avg: '$rating' },
          total_ratings: { $sum: 1 }
        }
      }
    ]);

    const comments = await Feedback.find({ comments: { $ne: '' } })
      .sort({ createdAt: -1 })
      .limit(10)
      .select('meal_type rating comments date student_name')
      .lean();

    const formattedComments = comments.map(c => ({
      meal_type: c.meal_type,
      rating: c.rating,
      comment: c.comments,
      date: c.date,
      student_name: c.student_name
    }));

    res.status(200).json({
      summary: summary.map(s => ({
        meal_type: s._id,
        average_rating: Math.round(s.average_rating * 100) / 100,
        total_ratings: s.total_ratings
      })),
      recentComments: formattedComments
    });
  } catch (error) {
    console.error('Fetch ratings analytics error:', error);
    res.status(500).json({ error: 'Database error fetching ratings analytics.' });
  }
};

module.exports = {
  saveRating,
  getTodayRatings,
  getRatingAnalytics
};
