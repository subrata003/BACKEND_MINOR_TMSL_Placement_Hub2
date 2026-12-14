const router = require('express').Router();
const fs = require('fs');
const fsp = require("fs/promises");
const path = require('path');
const Student = require('../models/Student');
const User = require('../models/User');
const Application = require('../models/Application');
const Interview = require('../models/Interview');
const Result = require('../models/Result');
const Notification = require('../models/Notification');
const { protect, authorize } = require('../middleware/auth');
const upload = require('../middleware/upload');
const asyncHandler = require('../utils/asyncHandler');
const {
  uploadOnCloudinary,
  deleteFromCloudinary
} = require("../service/cloudinary.service");
const { cloudinary } = require("../config/cloudinary");
const { isValidPhone, PHONE_ERROR } = require('../utils/phoneValidator');

async function serveStudentResume(student, req, res) {
  if (!student) return res.status(404).json({ message: 'Student profile not found' });

  const isDownload = req.query.download === '1' || req.query.download === 'true';
  const safeName = `${(student.name || 'resume').replace(/[^a-zA-Z0-9_-]/g, '_')}_${student.rollNumber || 'student'}.pdf`;
  const disposition = `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`;

  // 1. Legacy local file path
  if (typeof student.resume === 'string' && student.resume) {
    const localPath = path.join(__dirname, '..', student.resume);
    if (!fs.existsSync(localPath)) {
      return res.status(404).json({ message: 'Resume file not found on server' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', disposition);
    return res.sendFile(localPath);
  }

  // 2. Cloudinary resume
  const resumeUrl = student.resume?.url;
  const publicId = student.resume?.publicId;
  if (!resumeUrl) {
    return res.status(404).json({ message: 'No resume uploaded yet' });
  }

  const candidateUrls = [resumeUrl];
  if (publicId) {
    candidateUrls.push(
      cloudinary.url(publicId, { resource_type: 'raw', sign_url: true, secure: true }),
      cloudinary.utils.private_download_url(publicId, '', { resource_type: 'raw', type: 'upload' })
    );
  }

  let lastStatus = 502;
  for (const url of candidateUrls) {
    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(15000) });
      lastStatus = upstream.status;
      if (upstream.ok) {
        const arrayBuf = await upstream.arrayBuffer();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', disposition);
        return res.send(Buffer.from(arrayBuf));
      }
    } catch (err) {
      console.error('Resume fetch attempt failed:', err.message);
    }
  }

  if (lastStatus === 401 || lastStatus === 403) {
    return res.status(403).json({
      message:
        'Cloudinary blocked PDF delivery (401). In your Cloudinary Console, enable "Allow delivery of PDF and ZIP files" under Settings → Security.',
    });
  }

  return res.status(502).json({ message: 'Failed to fetch resume from Cloudinary' });
}


router.use(protect);

const EDITABLE = ['name', 'phone', 'department', 'branch', 'degree', 'passingYear', 'cgpa', 'percentage', 'tenthPercentage', 'twelfthPercentage', 'backlogs'];
const NUMERIC = ['passingYear', 'cgpa', 'percentage', 'tenthPercentage', 'twelfthPercentage', 'backlogs'];

// ── Student: view own profile ────────────────────────────────────
router.get('/me', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id }).populate('user', 'email');
  if (!student) return res.status(404).json({ message: 'Profile not found' });
  res.json(student);
}));


// ── Student: update own profile ──────────────────────────────────

router.put('/me', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  if (!student) return res.status(404).json({ message: 'Profile not found' });

  // Phone validation
  if (req.body.phone !== undefined && req.body.phone !== '') {
    if (!isValidPhone(req.body.phone)) {
      return res.status(400).json({ message: PHONE_ERROR });
    }
  }

  for (const f of EDITABLE) {
    if (req.body[f] === undefined) continue;
    const v = req.body[f];
    student[f] = NUMERIC.includes(f) ? (v === '' || v === null ? undefined : Number(v)) : v;
  }
  await student.save();
  await student.populate('user', 'email');
  res.json(student);
}));


// upload and update resume both are happend

router.post(
  "/me/resume",
  authorize("student"),
  upload.single("resume"),
  asyncHandler(async (req, res) => {

    // Check uploaded file
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Please attach a PDF file"
      });
    }

    try {
      // 1. Find logged-in student
      const student = await Student.findOne({
        user: req.user._id
      });

      if (!student) {
        return res.status(404).json({
          success: false,
          message: "Student profile not found"
        });
      }

      //  Store OLD public ID before updating
      const oldPublicId = student.resume?.publicId;

      //  Upload NEW resume to Cloudinary
      const cloudinaryResult = await uploadOnCloudinary(
        req.file.path,
        "raw"
      );

      if (!cloudinaryResult) {
        return res.status(500).json({
          success: false,
          message: "Resume upload failed"
        });
      }

      //  Update student document
      student.resume = {
        url: cloudinaryResult.secure_url,
        publicId: cloudinaryResult.public_id
      };

      try {
        await student.save();

      } catch (error) {

        // Database save failed: delete NEW uploaded resume
        await deleteFromCloudinary(
          cloudinaryResult.public_id,
          "raw"
        );

        throw error;
      }

      res.status(200).json({
        success: true,
        message: "Resume uploaded successfully",
        resume: student.resume,

      });

      //Delete old resume in background
      if (
        oldPublicId &&
        oldPublicId !== cloudinaryResult.public_id
      ) {
        setImmediate(async () => {
          try {
            await deleteFromCloudinary(oldPublicId, "raw");
          } catch (error) {
            console.error(
              "Old resume cleanup failed:",
              error
            );
          }
        });
      }

    } finally {
      // 7. Remove temporary local file
      if (req.file?.path) {
        await fsp.unlink(req.file.path).catch(error => {
          if (error.code !== "ENOENT") {
            console.error("Temporary file cleanup failed:", error);
          }
        });
      }
    }
  }
  )
);
// ── Student: view/download own resume ────────────────────────────
router.get('/me/resume', authorize('student'), asyncHandler(async (req, res) => {
  const student = await Student.findOne({ user: req.user._id });
  return serveStudentResume(student, req, res);
}));

// ---------- Admin: manage students ----------
// Search + filters: ?search=&department=&passingYear=&minCgpa=&placementStatus=&page=&limit=

router.get('/', authorize('admin'), asyncHandler(async (req, res) => {
  const { search, department, passingYear, minCgpa, placementStatus } = req.query;
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const q = {};
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = [{ name: rx }, { rollNumber: rx }];
  }
  if (department) q.department = new RegExp(`^${department.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  if (passingYear !== undefined && passingYear !== '') {
    const py = Number(passingYear);
    if (!Number.isNaN(py)) q.passingYear = py;
  }
  if (minCgpa !== undefined && minCgpa !== '') {
    const cgpa = Number(minCgpa);
    if (!Number.isNaN(cgpa)) q.cgpa = { $gte: cgpa };
  }
  if (placementStatus) q.placementStatus = placementStatus;

  const [students, total] = await Promise.all([
    Student.find(q).populate('user', 'email').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Student.countDocuments(q),
  ]);
  res.json({ students, total, page, pages: Math.ceil(total / limit) });
}));

router.get('/:id/resume', authorize('admin'), asyncHandler(async (req, res) => {
  const student = await Student.findById(req.params.id);
  return serveStudentResume(student, req, res);
}));

router.get('/:id', authorize('admin'), asyncHandler(async (req, res) => {
  const student = await Student.findById(req.params.id).populate('user', 'email');
  if (!student) return res.status(404).json({ message: 'Student not found' });
  res.json(student);
}));

router.delete('/:id', authorize('admin'), asyncHandler(async (req, res) => {
  const student = await Student.findById(req.params.id);
  if (!student) return res.status(404).json({ message: 'Student not found' });
  if (student.resume?.publicId) {
    const delRes = await deleteFromCloudinary(student.resume.publicId, 'raw');
    if (!delRes?.success) {
      console.error('Failed to delete student resume from Cloudinary:', delRes?.message);
    }
  } else if (typeof student.resume === 'string' && student.resume) {
    fs.unlink(path.join(__dirname, '..', student.resume), () => { });
  }
  await Promise.all([
    Application.deleteMany({ student: student._id }),
    Interview.deleteMany({ student: student._id }),
    Result.deleteMany({ student: student._id }),
    Notification.deleteMany({ user: student.user }),
  ]);
  await User.findByIdAndDelete(student.user);
  await student.deleteOne();
  res.json({ message: 'Student removed' });
}));

module.exports = router;
