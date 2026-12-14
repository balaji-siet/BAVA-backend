const mongoose = require('mongoose');

const idempotencyKeySchema = new mongoose.Schema({
  key: { 
    type: String, 
    required: true, 
    index: true 
  },
  principal: {
    type: String,
    required: true,
    index: true
  },
  opType: {
    type: String,
    enum: ['SAVE', 'CANCEL'],
    required: true,
    index: true
  },
  scopedKey: {
    type: String,
    required: true,
    unique: true,
    index: true
  },
  requestHash: {
    type: String,
    required: true
  },
  status: {
    type: String,
    enum: ['IN_PROGRESS', 'COMPLETED'],
    default: 'IN_PROGRESS',
    index: true
  },
  response: { 
    type: mongoose.Schema.Types.Mixed, 
    default: null
  },
  statusCode: { 
    type: Number, 
    default: 200 
  },
  createdAt: { 
    type: Date, 
    default: Date.now, 
    expires: 86400 // TTL index: auto-delete after 24 hours
  }
});

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);
