
const router = require('express').Router();

const Job = require('../models/Job');
const Company = require('../models/Company');
const Student = require('../models/Student');
const User = require('../models/User');
const Application = require('../models/Application');

const Notification = require('../models/Notification');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { checkEligibility } = require('../utils/eligibility');

const { sendMailBatch, jobAnnouncementTemplate } = require('../utils/mailer');
const { expireJobs } = require('../utils/deadlineGuard');


// ==========================================
// Notify eligible students about new drive
// ==========================================

async function notifyEligibleStudents(job) {
  try {
    if (!job || job.status !== 'Open') return { notified: 0, emailsSent: 0, emailsFailed: 0 };

    const students = await Student.find()
      .select('user name department branch degree cgpa percentage backlogs passingYear placementStatus');

    const eligibleStudents = students.filter((student) => checkEligibility(student, job).eligible);
    if (!eligibleStudents.length) {
      console.log(`No eligible students for ${job.title}`);
      return { notified: 0, emailsSent: 0, emailsFailed: 0 };
    }

    const companyName = job.company?.name || 'Company';
    const deadline = new Date(job.deadline).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'long',
      year: 'numeric',
    });
    const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
    const title = 'New Placement Drive';
    const message = `${companyName} is hiring for ${job.title}. Apply before ${deadline}.`;

    // 1. Create all in-app notifications in one batch
    const userIds = eligibleStudents.map((s) => s.user).filter(Boolean);
    if (userIds.length) {
      await Notification.insertMany(
        userIds.map((userId) => ({ user: userId, title, message })),
        { ordered: false }
      );
    }

    // 2. Fetch all eligible student emails in one query
    const users = await User.find({ _id: { $in: userIds } }).select('email').lean();
    const emailByUserId = Object.fromEntries(users.map((u) => [String(u._id), u.email]));

    const mailMsgs = [];
    for (const student of eligibleStudents) {
      const email = emailByUserId[String(student.user)];
      if (!email) continue;
      mailMsgs.push({
        to: email,
        subject: `[Placement Cell] New Drive: ${companyName} — ${job.title}`,
        text: message,
        html: jobAnnouncementTemplate({
          studentName: student.name || 'Student',
          companyName,
          jobTitle: job.title,
          jobType: job.jobType || 'Full-time',
          location: job.location || 'To be announced',
          packageLPA: job.package ? `${job.package} LPA` : 'As per company norms',
          deadline,
          portalUrl,
        }),
      });
    }

    // 3. Send emails in batches in the background so the API responds quickly
    sendMailBatch(mailMsgs)
      .then((results) => {
        const sent = results.filter((r) => r.success).length;
        console.log(`Drive notifications for "${job.title}": ${userIds.length} in-app, ${sent}/${mailMsgs.length} emails sent.`);
      })
      .catch((err) => {
        console.error(`Drive batch email failed for "${job.title}":`, err.message);
      });

    return { notified: userIds.length, queuedEmails: mailMsgs.length };
  } catch (error) {
    console.error('notifyEligibleStudents failed:', error.message);
    return { notified: 0, queuedEmails: 0, error: error.message };
  }
}


// ==========================================
// Authentication middleware
// ==========================================

router.use(protect);


// ==========================================
// GET /api/jobs
// Admin: All jobs with application counts
// Student: Open jobs with eligibility
// ==========================================

router.get('/', asyncHandler(async (req, res) => {

  await expireJobs();

  // Admin view
  if (req.user.role === 'admin') {

    const [jobs, counts] = await Promise.all([

      Job.find()
        .populate('company', 'name')
        .sort({ createdAt: -1 })
        .lean(),

      Application.aggregate([
        {
          $group: {
            _id: '$job',
            n: { $sum: 1 }
          }
        }
      ])

    ]);

    const map = Object.fromEntries(
      counts.map(c => [String(c._id), c.n])
    );

    return res.json(
      jobs.map(job => ({
        ...job,
        applicationCount: map[String(job._id)] || 0
      }))
    );
  }

  // Student view
  const student = await Student.findOne({
    user: req.user._id
  });

  if (!student) {
    return res.status(404).json({
      message: 'Student profile not found'
    });
  }

  const [jobs, apps] = await Promise.all([

    Job.find({
      status: { $in: ['Open', 'Expired'] }
    })
      .populate('company', 'name website industry')
      .sort({ deadline: 1 })
      .lean(),

    Application.find({
      student: student._id
    })
      .select('job status')
      .lean()

  ]);

  const applied = Object.fromEntries(
    apps.map(app => [String(app.job), app.status])
  );

  const now = new Date();

  const response = jobs.map(job => {

    const { eligible, reasons } =
      checkEligibility(student, job);

    const deadlinePassed =
      new Date(job.deadline) <= now;

    return {
      ...job,
      eligible,
      reasons,
      applicationStatus: applied[String(job._id)] || null,
      deadlinePassed,
      isExpired: deadlinePassed
    };

  });

  res.json(response);

}));


// ==========================================
// GET /api/jobs/:id
// ==========================================

router.get('/:id', asyncHandler(async (req, res) => {

  const job = await Job.findById(req.params.id)
    .populate('company');

  if (!job) {
    return res.status(404).json({
      message: 'Job not found'
    });
  }

  res.json(job);

}));


// ==========================================
// POST /api/jobs
// Create job + notify eligible students
// ==========================================




const TZ_OFFSET = '+05:30';

// "2026-12-13" → 2026-12-13 23:59:59.999 IST
const toEndOfDay = (value) => {
  const dateStr = typeof value === 'string'
    ? value.slice(0, 10)
    : new Date(value).toISOString().slice(0, 10);
  return new Date(`${dateStr}T23:59:59.999${TZ_OFFSET}`);
};

// MAKAUT: Percentage = (CGPA − 0.75) × 10
const cgpaToPercentage = (cgpa) => {
  const c = parseFloat(cgpa);
  if (isNaN(c) || c <= 0) return 0;
  return Number(Math.min(100, Math.max(0, (c - 0.75) * 10)).toFixed(2));
};

const pickJobFields = (body = {}) => {
  const allowed = ['company', 'title', 'description', 'jobType', 'location', 'package', 'eligibility', 'deadline', 'status'];
  const out = {};
  for (const key of allowed) {
    if (body[key] !== undefined) out[key] = body[key];
  }

  // Deadline → end of that day
  if (out.deadline) {
    const d = toEndOfDay(out.deadline);
    if (isNaN(d)) throw Object.assign(new Error('Invalid deadline'), { status: 400 });
    out.deadline = d;
  }

  // Min percentage is always calculated from min CGPA
  if (out.eligibility) {
    out.eligibility = { ...out.eligibility }; // copy, don't change req.body
    if (out.eligibility.minCgpa !== undefined && out.eligibility.minCgpa !== '') {
      const c = parseFloat(out.eligibility.minCgpa);
      if (isNaN(c) || c < 0 || c > 10) {
        throw Object.assign(new Error('Minimum CGPA must be between 0 and 10'), { status: 400 });
      }
      out.eligibility.minCgpa = c;
      out.eligibility.minPercentage = cgpaToPercentage(c);
    }
  }

  return out;
};

router.post(
  '/',
  authorize('admin'),
  asyncHandler(async (req, res) => {
    if (!req.body.company || !(await Company.exists({ _id: req.body.company }))) {
      return res.status(404).json({ message: 'Company not found' });
    }

    const data = pickJobFields(req.body);

    if (!data.deadline) {
      return res.status(400).json({ message: 'Deadline is required' });
    }
    if (data.deadline < new Date()) {
      return res.status(400).json({ message: 'Deadline cannot be in the past' });
    }

    data.status = 'Open'; // a new job always starts as Open

    const job = await Job.create(data);
    const populated = await job.populate('company', 'name');

    await notifyEligibleStudents(populated);

    res.status(201).json(populated);
  })
);

// ==========================================
// PUT /api/jobs/:id
// ==========================================
router.put(
  '/:id',
  authorize('admin'),
  asyncHandler(async (req, res) => {
    const existing = await Job.findById(req.params.id);

    if (!existing) {
      return res.status(404).json({ message: 'Job not found' });
    }

    if (existing.resultDeclared) {
      return res.status(400).json({
        message: 'Final results have been declared. This job is locked.'
      });
    }

    const updateData = pickJobFields(req.body);

    if (updateData.company && !(await Company.exists({ _id: updateData.company }))) {
      return res.status(404).json({ message: 'Company not found' });
    }

    const finalDeadline = updateData.deadline || existing.deadline;
    const now = new Date();

    // Deadline in the future + job is Expired → reopen it
    if (finalDeadline > now && (updateData.status || existing.status) === 'Expired') {
      updateData.status = 'Open';
    }

    // Deadline in the past → job can't be Open
    if (finalDeadline < now && (updateData.status || existing.status) === 'Open') {
      updateData.status = 'Expired';
    }

    const job = await Job.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
      runValidators: true
    }).populate('company', 'name');

    // Notify only when the job goes from not-Open to Open
    if (existing.status !== 'Open' && job.status === 'Open') {
      await notifyEligibleStudents(job);
    }

    res.json(job);
  })
);


// ==========================================
// DELETE /api/jobs/:id
// Delete job if no applications exist
// ==========================================

router.delete(
  '/:id',
  authorize('admin'),
  asyncHandler(async (req, res) => {

    if (await Application.exists({
      job: req.params.id
    })) {
      return res.status(400).json({
        message: 'Job has applications — close it instead of deleting'
      });
    }

    const job = await Job.findByIdAndDelete(
      req.params.id
    );

    if (!job) {
      return res.status(404).json({
        message: 'Job not found'
      });
    }

    res.json({
      message: 'Job deleted'
    });

  })
);


module.exports = router;
