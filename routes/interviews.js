const router = require('express').Router();
const Interview   = require('../models/Interview');
const Application = require('../models/Application');
const Student     = require('../models/Student');
const User        = require('../models/User');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const notify       = require('../utils/notify');
const { sendMail, interviewCancellationTemplate } = require('../utils/mailer');
const { validateInterviewDate } = require('../utils/interviewDateGuard');

router.use(protect);

const populateJob = { path: 'job', select: 'title company resultDeclared', populate: { path: 'company', select: 'name' } };

// ── Admin: schedule individual interview ─────────────────────────
router.post('/', authorize('admin'), asyncHandler(async (req, res) => {
  const { applicationId, roundNumber, roundName, date, time, mode, venue, meetingLink, additionalInstructions } = req.body;
  const app = await Application.findById(applicationId)
    .populate('student', 'user name')
    .populate({ path: 'job', populate: 'company' });
  if (!app || !app.student || !app.job) return res.status(404).json({ message: 'Application not found' });
  if (app.job.resultDeclared) return res.status(400).json({ message: 'Final results declared. No scheduling allowed.' });
  if (!['Shortlisted', 'Interview Scheduled'].includes(app.status)) {
    return res.status(400).json({ message: 'Shortlist the candidate before scheduling an interview' });
  }

  const dateError = await validateInterviewDate({
    date,
    job: app.job,
    roundNumber: roundNumber || 1,
    applicationId: app._id,
  });
  if (dateError) {
    return res.status(400).json({ message: dateError });
  }

  const effectiveMode = mode || 'Online';
  if (effectiveMode === 'Online' && !meetingLink && !venue) {
    return res.status(400).json({ message: 'Meeting link or venue is required for Online interviews' });
  }
  if (effectiveMode === 'Offline' && !venue) {
    return res.status(400).json({ message: 'Venue is required for Offline interviews' });
  }

  const interview = await Interview.create({
    application: app._id,
    student: app.student._id,
    job: app.job._id,
    roundNumber,
    roundName,
    date,
    time,
    mode: effectiveMode,
    meetingLink: meetingLink || (effectiveMode === 'Online' ? venue : undefined),
    venue,
    additionalInstructions,
  });
  app.status = 'Interview Scheduled';
  await app.save();

  const companyName = app.job.company?.name || 'the company';
  await notify(
    app.student.user,
    'Interview Scheduled',
    `${roundName || 'Interview'} for ${app.job.title} at ${companyName} on ${new Date(date).toDateString()} at ${time}.`
  );
  res.status(201).json(interview);
}));

// ── Admin: list all interviews ───────────────────────────────────
router.get('/', authorize('admin'), asyncHandler(async (req, res) => {
  const q = {};
  if (req.query.job)    q.job    = req.query.job;
  if (req.query.status) q.status = req.query.status;
  const interviews = await Interview.find(q)
    .populate('student', 'name rollNumber')
    .populate(populateJob)
    .sort({ date: 1 });
  res.json(interviews);
}));

// ── Student: my interviews ───────────────────────────────────────
router.get('/my', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Student profile not found' });
  const interviews = await Interview.find({ student: student._id }).populate(populateJob).sort({ date: 1 });
  res.json(interviews);
}));

// ── Admin: cancel interview ──────────────────────────────────────
router.patch('/:id/cancel', authorize('admin'), asyncHandler(async (req, res) => {
  const { reason } = req.body;
  const iv = await Interview.findById(req.params.id)
    .populate({ path: 'student', select: 'user name' })
    .populate({ path: 'application' })
    .populate(populateJob);
  if (!iv) return res.status(404).json({ message: 'Interview not found' });
  if (iv.status === 'Cancelled') return res.status(400).json({ message: 'Interview already cancelled' });

  iv.status = 'Cancelled';
  iv.cancelledAt = new Date();
  iv.cancellationReason = reason || 'Administrative reasons';
  await iv.save();

  // Return application to 'Shortlisted' only if no other scheduled interview exists
  if (iv.application) {
    const hasOtherScheduled = await Interview.exists({
      application: iv.application._id,
      status: 'Scheduled',
      _id: { $ne: iv._id },
    });
    if (!hasOtherScheduled && iv.application.status === 'Interview Scheduled') {
      iv.application.status = 'Shortlisted';
      await iv.application.save();
    }
  }

  // Notify student
  const companyName = iv.job?.company?.name || 'the company';
  const jobTitle = iv.job?.title || 'Job Drive';
  const displayDate = new Date(iv.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });
  const shortMsg = `Your interview for ${jobTitle} at ${companyName} (${iv.roundName}) has been cancelled. Reason: ${iv.cancellationReason}`;
  if (iv.student?.user) {
    await notify(iv.student.user, 'Interview Cancelled', shortMsg, { sendEmail: false });

    const userDoc = await User.findById(iv.student.user).select('email');
    if (userDoc?.email) {
      await sendMail({
        to: userDoc.email,
        subject: `[Placement Cell] Interview Cancelled — ${jobTitle}`,
        text: shortMsg,
        html: interviewCancellationTemplate({
          studentName: iv.student.name || 'Student',
          companyName,
          jobTitle,
          roundName:   iv.roundName,
          date:        displayDate,
          time:        iv.time,
          reason:      iv.cancellationReason,
          portalUrl:   process.env.CLIENT_URL || 'http://localhost:5173',
        }),
      });
    }
  }

  res.json({ message: 'Interview cancelled and student notified.', interview: iv });
}));

// ── Admin: delete interview (hard) ───────────────────────────────
router.delete('/:id', authorize('admin'), asyncHandler(async (req, res) => {
  const iv = await Interview.findByIdAndDelete(req.params.id);
  if (!iv) return res.status(404).json({ message: 'Interview not found' });
  const hasOtherScheduled = await Interview.exists({ application: iv.application, status: 'Scheduled' });
  if (!hasOtherScheduled) {
    const appDoc = await Application.findById(iv.application);
    if (appDoc && appDoc.status === 'Interview Scheduled') {
      appDoc.status = 'Shortlisted';
      await appDoc.save();
    }
  }
  res.json({ message: 'Interview deleted' });
}));

module.exports = router;
