
const mongoose = require('mongoose');

const companyAlertSchema = new mongoose.Schema({

  company: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true
  },

  // Alert comparison type
  alertType: {
    type: String,
    enum: [
      'YEAR_WISE',
      'SAME_MONTH_YEAR_WISE',
      'MONTH_OVER_MONTH'
    ],
    required: true
  },

  // Previous year
  previousYear: {
    type: Number,
    required: true
  },

  // Current year
  currentYear: {
    type: Number,
    required: true
  },

  // Previous month (1-12)
  previousMonth: {
    type: Number,
    min: 1,
    max: 12,
    default: null
  },

  // Current month (1-12)
  currentMonth: {
    type: Number,
    min: 1,
    max: 12,
    default: null
  },

  // Unique identifier for each comparison
  alertKey: {
    type: String,
    required: true
  },

  emailSent: {
    type: Boolean,
    default: false
  },

  sentAt: {
    type: Date,
    default: null
  }

}, { timestamps: true });


// Prevent duplicate alert records
companyAlertSchema.index(
  { company: 1, alertKey: 1 },
  { unique: true }
);

module.exports = mongoose.model(
  'CompanyAlert',
  companyAlertSchema
);
