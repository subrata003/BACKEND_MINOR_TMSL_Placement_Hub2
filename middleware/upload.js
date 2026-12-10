const multer = require('multer');
const path = require('path');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, '..', 'uploads', 'resumes')),
  filename: (req, file, cb) => {
    const userId = req.user?._id ? String(req.user._id) : 'anon';
    const baseName = path.basename(file.originalname || 'resume.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${userId}-${Date.now()}-${baseName}`);
  },
});

// PDF only, max 2 MB
module.exports = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.mimetype === 'application/pdf' && ext === '.pdf') {
      return cb(null, true);
    }
    const err = new Error('Only PDF files are allowed');
    err.status = 400;
    cb(err);
  },
});
