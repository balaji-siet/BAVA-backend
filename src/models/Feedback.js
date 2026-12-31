const mongoose = require('mongoose');

const statusHistorySchema = new mongoose.Schema({
  from_status: { type: String, required: true },
  to_status: { type: String, required: true },
  supervisor_id: { type: String, required: true },
  supervisor_name: { type: String, default: '' },
  remark: { type: String, default: '' },
  timestamp: { type: Date, default: Date.now }
}, { _id: false });

const feedbackSchema = new mongoose.Schema({
  student_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Student' },
  roll_number: { type: String, required: true },
  student_name: { type: String, required: true },
  meal_type: { type: String, required: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comments: { type: String, default: '' },
  photo_url: { type: String, default: '' },
  photo: {
    data: { type: Buffer, select: false },
    contentType: { type: String, default: '' },
    sizeBytes: { type: Number, default: 0 },
    uploadedAt: { type: Date, default: null }
  },
  date: { type: String, default: () => new Date().toISOString().split('T')[0] },
  status: {
    type: String,
    enum: ['PENDING', 'IN_PROGRESS', 'RESOLVED', 'REJECTED'],
    default: 'PENDING',
    index: true,
    get: v => v || 'PENDING'
  },
  resolution_remark: { type: String, default: '' },
  resolved_at: { type: Date, default: null },
  resolved_by: {
    supervisor_id: { type: String, default: '' },
    name: { type: String, default: '' }
  },
  assigned_to: { type: String, default: '' },
  status_history: { type: [statusHistorySchema], default: [] }
}, {
  timestamps: true
});

feedbackSchema.index({ student_id: 1, date: 1 });
feedbackSchema.index({ student_id: 1, createdAt: -1 });
feedbackSchema.index({ roll_number: 1, createdAt: -1 });
feedbackSchema.index({ createdAt: -1 });
feedbackSchema.index({ date: 1, meal_type: 1 });
feedbackSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('Feedback', feedbackSchema);
