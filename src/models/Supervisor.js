const mongoose = require('mongoose');

const supervisorSchema = new mongoose.Schema({
  supervisor_id: { type: String, required: true, unique: true, index: true },
  name: { type: String, required: true },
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
  role: { type: String, default: 'supervisor' },
  tokenVersion: { type: Number, default: 0 },
  pushToken: { type: String, default: null },
  resetOtpHash: { type: String, default: null },
  resetOtpExpiresAt: { type: Date, default: null },
  resetOtpAttempts: { type: Number, default: 0 },
  resetOtpUsed: { type: Boolean, default: false }
}, {
  timestamps: true
});

module.exports = mongoose.model('Supervisor', supervisorSchema);
