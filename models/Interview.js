const mongoose = require('mongoose');

const interviewSchema = new mongoose.Schema(
  {
    application: { type: mongoose.Schema.Types.ObjectId, ref: 'Application', required: true },
    student:     { type: mongoose.Schema.Types.ObjectId, ref: 'Student',     required: true },
    job:         { type: mongoose.Schema.Types.ObjectId, ref: 'Job',         required: true },
    roundNumber: { type: Number, default: 1, min: 1 },
    roundName:   { type: String, default: 'Technical Interview' },
    date:        { type: Date,   required: [true, 'Interview date is required'] },
    time:        { type: String, required: [true, 'Interview time is required'] },
    endTime:     String,
    mode:        { type: String, enum: ['Online', 'Offline'], default: 'Online' },
    // Online fields
    meetingPlatform:     String,
    meetingLink:         String,
    meetingInstructions: String,
    // Offline fields
    venue:           String, // meeting link (Online legacy) OR physical venue (Offline)
    buildingRoom:    String,
    completeAddress: String,
    reportingTime:   String,
    venueInstructions: String,
    // Rich interview info
    whatWillHappen:         String,
    description:            String,
    topics:                 String,
    additionalInstructions: String,
    // Cancellation
    status:             { type: String, enum: ['Scheduled', 'Cancelled'], default: 'Scheduled' },
    cancelledAt:        Date,
    cancellationReason: String,
  },
  { timestamps: true }
);

interviewSchema.index(
  { application: 1, roundNumber: 1 },
  { unique: true, partialFilterExpression: { status: 'Scheduled' } }
);

module.exports = mongoose.model('Interview', interviewSchema);
