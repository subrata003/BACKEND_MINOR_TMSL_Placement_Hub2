const router = require('express').Router();
const Application = require('../models/Application');
const Student = require('../models/Student');
const Job = require('../models/Job');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const notify = require('../utils/notify');
const User = require('../models/User');
const { sendMail, applicationRejectionTemplate } = require('../utils/mailer');
const { checkEligibility, missingProfileFields } = require('../utils/eligibility');
const { expireJobs } = require('../utils/deadlineGuard');

router.use(protect);

const FINAL = ['Selected', 'Rejected', 'Withdrawn'];

// ── Student: submit application ──────────────────────────────────
router.post('/', authorize('student'), asyncHandler(async (req, res) => {
  const { jobId } = req.body;
  const [student, job] = await Promise.all([
    Student.findOne({ user: req.user._id }),
    Job.findById(jobId).populate('company', 'name'),
  ]);
  if (!student) return res.status(404).json({ message: 'Student profile not found' });
  if (!job) return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Final results declared. Applications closed.' });

  // Server-side deadline / status check (auto-expire first)
  if (new Date(job.deadline) < new Date()) {
    await expireJobs();
    return res.status(400).json({ message: 'Application deadline has passed' });
  }
  if (job.status !== 'Open') {
    return res.status(400).json({ message: job.status === 'Expired' ? 'Application deadline has expired' : 'This drive is closed' });
  }

  const missing = missingProfileFields(student);
  if (missing.length) return res.status(400).json({ message: `Complete your profile first. Missing: ${missing.join(', ')}` });

  const { eligible, reasons } = checkEligibility(student, job);
  if (!eligible) return res.status(403).json({ message: `Not eligible: ${reasons.join('; ')}` });

  if (await Application.exists({ student: student._id, job: job._id })) {
    return res.status(409).json({ message: 'You have already applied for this job' });
  }
  const application = await Application.create({ student: student._id, job: job._id });
  const companyName = job.company?.name || 'the company';
  await notify(req.user._id, 'Application submitted', `You applied to ${job.title} at ${companyName}.`);
  res.status(201).json(application);
}));

// ── Student: my applications ─────────────────────────────────────
router.get('/my', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Student profile not found' });
  const apps = await Application.find({ student: student._id })
    .populate({ path: 'job', select: 'title package deadline company resultDeclared', populate: { path: 'company', select: 'name' } })
    .sort({ createdAt: -1 });
  res.json(apps);
}));

// ── Student: withdraw ────────────────────────────────────────────
router.patch('/:id/withdraw', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Student profile not found' });
  const app = await Application.findOne({ _id: req.params.id, student: student._id });
  if (!app) return res.status(404).json({ message: 'Application not found' });
  if (FINAL.includes(app.status)) return res.status(400).json({ message: `Cannot withdraw: application is ${app.status}` });
  app.status = 'Withdrawn';
  await app.save();
  res.json(app);
}));

// ── Admin: list (filterable) ──────────────────────────────────────
router.get('/', authorize('admin'), asyncHandler(async (req, res) => {
  const q = {};
  if (req.query.job)    q.job    = req.query.job;
  if (req.query.status) q.status = req.query.status;
  const apps = await Application.find(q)
    .populate('student', 'name rollNumber department branch degree cgpa percentage backlogs resume placementStatus user')
    .populate({ path: 'job', select: 'title package deadline company resultDeclared', populate: { path: 'company', select: 'name' } })
    .sort({ createdAt: -1 });
  res.json(apps);
}));

// ── Admin: update status (shortlist / review / reject) ───────────
router.patch('/:id/status', authorize('admin'), asyncHandler(async (req, res) => {
  const { status, reason } = req.body;
  if (!['Under Review', 'Shortlisted', 'Rejected'].includes(status)) {
    return res.status(400).json({ message: 'Status must be Under Review, Shortlisted or Rejected' });
  }
  const app = await Application.findById(req.params.id).populate('student', 'user name').populate({ path: 'job', populate: 'company' });
  if (!app || !app.student || !app.job) return res.status(404).json({ message: 'Application not found' });
  if (FINAL.includes(app.status)) return res.status(400).json({ message: `Application already ${app.status}` });
  if (app.job.resultDeclared) return res.status(400).json({ message: 'Final results declared. No further changes allowed.' });

  const companyName = app.job.company?.name || 'the company';
  app.status = status;

  if (status === 'Rejected') {
    const rejReason = (reason || '').trim() || 'Not shortlisted by Placement Cell';
    app.rejectionReason = rejReason;

    const title = `Application Rejected — ${app.job.title}`;
    const msg = `Your application for ${app.job.title} at ${companyName} has been rejected. Reason: ${rejReason}`;
    await notify(app.student.user, title, msg, { sendEmail: false });

    const userDoc = await User.findById(app.student.user).select('email');
    if (userDoc?.email) {
      const emailRes = await sendMail({
        to: userDoc.email,
        subject: `[Placement Cell] Application Update — ${app.job.title} at ${companyName}`,
        text: msg,
        html: applicationRejectionTemplate({
          studentName: app.student.name || 'Student',
          companyName,
          jobTitle: app.job.title,
          reason: rejReason,
          portalUrl: process.env.CLIENT_URL || 'http://localhost:5173',
        }),
      });
      app.rejectionEmailSent = !!emailRes?.success;
    }
    await app.save();
    return res.json(app);
  }

  await app.save();
  await notify(app.student.user, `Application ${status}`, `Your application for ${app.job.title} at ${companyName} is now "${status}".`);
  res.json(app);
}));

module.exports = router;
