const mongoose = require('mongoose');

const studentSchema = new mongoose.Schema({
  name: { type: String, required: true },
  roll_number: { type: String, required: true, unique: true, index: true },
  department: { type: String, required: true },
  year: { type: String, default: '1' },
  hostel_block: { type: String, default: 'A' },
  room_number: { type: String, default: '101' },
  email: {
    type: String,
    required: true,
    unique: true,
    index: true,
    validate: {
      validator: function(v) {
        return /^[^\s@]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}$/.test(v);
      },
      message: 'Enter a valid email address.'
    }
  },
  phone: {
    type: String,
    default: '',
    validate: {
      validator: function(v) {
        if (!v) return true;
        return /^[6-9]\d{9}$/.test(v);
      },
      message: 'Enter a valid 10-digit mobile number.'
    }
  },
  password: { type: String, required: true },
  nfc_card_id: { type: String, default: null, index: true },
  reservationDeviceTokenHash: { type: String, default: null, select: false },
  reservationDeviceBoundAt: { type: Date, default: null },
  reservationDeviceLastUsedAt: { type: Date, default: null },
  reservationDeviceResetAt: { type: Date, default: null },
  points: { type: Number, default: 0 },
  pushToken: { type: String, default: null },
  resetOtpHash: { type: String, default: null },
  resetOtpExpiresAt: { type: Date, default: null },
  resetOtpAttempts: { type: Number, default: 0 },
  resetOtpUsed: { type: Boolean, default: false },
  role: { type: String, default: 'student', enum: ['student'] },
  status: { type: String, default: 'active' },
  tokenVersion: { type: Number, default: 0 }
}, {
  timestamps: true
});

studentSchema.index({ status: 1, points: -1 });

module.exports = mongoose.model('Student', studentSchema);
