const router = require('express').Router();
const Result  = require('../models/Result');
const Application = require('../models/Application');
const Student = require('../models/Student');
const Job     = require('../models/Job');
const User    = require('../models/User');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const notify = require('../utils/notify');
const { sendMail, finalResultTemplate } = require('../utils/mailer');

router.use(protect);

const populateJob = { path: 'job', select: 'title package company resultDeclared', populate: { path: 'company', select: 'name' } };

// ── Admin: declare individual result ─────────────────────────────
router.post('/', authorize('admin'), asyncHandler(async (req, res) => {
  const { applicationId, status, remarks } = req.body;
  if (!['Selected', 'Rejected'].includes(status)) {
    return res.status(400).json({ message: 'Result must be Selected or Rejected' });
  }
  const app = await Application.findById(applicationId)
    .populate('student')
    .populate({ path: 'job', populate: 'company' });
  if (!app) return res.status(404).json({ message: 'Application not found' });
  if (app.status === 'Withdrawn') return res.status(400).json({ message: 'Application was withdrawn' });
  if (app.job.resultDeclared) return res.status(400).json({ message: 'Final results declared. No further changes.' });

  if (status === 'Selected' && !['Shortlisted', 'Interview Scheduled', 'Selected'].includes(app.status)) {
    return res.status(400).json({ message: 'Only shortlisted / interviewed candidates can be selected' });
  }

  const rawPkg = req.body.package;
  const pkg = rawPkg !== undefined && rawPkg !== '' ? Number(rawPkg) : app.job.package;
  if (rawPkg !== undefined && rawPkg !== '' && (Number.isNaN(pkg) || pkg < 0)) {
    return res.status(400).json({ message: 'Invalid package value' });
  }

  const updateOp =
    status === 'Selected'
      ? {
          $set: {
            application: app._id,
            student: app.student._id,
            job: app.job._id,
            status,
            package: pkg,
            remarks,
            declaredBy: req.user._id,
          },
        }
      : {
          $set: {
            application: app._id,
            student: app.student._id,
            job: app.job._id,
            status,
            remarks,
            declaredBy: req.user._id,
          },
          $unset: { package: 1 },
        };

  const result = await Result.findOneAndUpdate(
    { application: app._id },
    updateOp,
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
  );

  app.status = status;
  await app.save();

  const companyName = app.job.company?.name || 'the company';

  if (status === 'Selected') {
    await Student.findByIdAndUpdate(app.student._id, {
      placementStatus: 'Placed',
      placedCompany: companyName,
      placedPackage: pkg,
    });
  } else {
    const otherSelected = await Result.findOne({
      student: app.student._id,
      status: 'Selected',
      _id: { $ne: result._id },
    }).populate({ path: 'job', populate: { path: 'company', select: 'name' } });

    if (!otherSelected) {
      await Student.findByIdAndUpdate(app.student._id, {
        $set: { placementStatus: 'Unplaced' },
        $unset: { placedCompany: 1, placedPackage: 1 },
      });
    }
  }

  // In-app notification (email sent below with finalResultTemplate)
  const userDoc = await User.findById(app.student.user).select('email');
  const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  const msg = status === 'Selected'
    ? `Congratulations! You have been selected by ${companyName} for ${app.job.title}.`
    : `Thank you for applying to ${companyName}. You were not selected this time.`;
  await notify(
    app.student.user,
    status === 'Selected' ? '🎉 Congratulations! You are Selected' : 'Result Declared',
    msg,
    { sendEmail: false }
  );
  if (userDoc?.email) {
    await sendMail({
      to: userDoc.email,
      subject: `[Placement Cell] Result — ${app.job.title}`,
      text: msg,
      html: finalResultTemplate({
        studentName: app.student.name,
        companyName,
        jobTitle:    app.job.title,
        status,
        packageLPA:  pkg !== undefined && pkg !== null ? `${pkg} LPA` : null,
        remarks,
        portalUrl,
      }),
    });
  }
  res.status(201).json(result);
}));

// ── Admin: declare BULK final results for a job and lock it ───────
router.post('/declare-final', authorize('admin'), asyncHandler(async (req, res) => {
  const { jobId } = req.body;
  if (!jobId) return res.status(400).json({ message: 'jobId is required' });

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job) return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Results already declared for this job.' });

  // Lock job
  job.resultDeclared    = true;
  job.resultDeclaredAt  = new Date();
  job.resultDeclaredBy  = req.user._id;
  job.status = 'Closed';
  await job.save();

  res.json({
    message: `Final results declared for ${job.company.name} — ${job.title}. Job is now locked.`,
    jobId,
    declaredAt: job.resultDeclaredAt,
  });
}));

// ── Admin: list all results ───────────────────────────────────────
router.get('/', authorize('admin'), asyncHandler(async (req, res) => {
  const results = await Result.find()
    .populate('student', 'name rollNumber department')
    .populate(populateJob)
    .sort({ createdAt: -1 });
  res.json(results);
}));

// ── Student: my results ───────────────────────────────────────────
router.get('/my', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Student profile not found' });

  const [results, rejectedApps] = await Promise.all([
    Result.find({ student: student._id }).populate(populateJob).sort({ createdAt: -1 }).lean(),
    Application.find({ student: student._id, status: 'Rejected' })
      .populate(populateJob)
      .sort({ updatedAt: -1 })
      .lean(),
  ]);

  const resultAppIds = new Set(results.map((r) => String(r.application)));
  const synthesizedRejections = rejectedApps
    .filter((app) => !resultAppIds.has(String(app._id)))
    .map((app) => ({
      _id: `app-${app._id}`,
      application: app._id,
      student: student._id,
      job: app.job,
      status: 'Rejected',
      remarks: app.rejectionReason || 'Not shortlisted / Rejected',
      createdAt: app.updatedAt || app.createdAt,
    }));

  const combined = [...results, ...synthesizedRejections].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );

  res.json(combined);
}));

module.exports = router;
