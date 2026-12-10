const router = require('express').Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Student = require('../models/Student');
const OtpVerification = require('../models/OtpVerification');
const PasswordReset = require('../models/PasswordReset');
const { protect } = require('../middleware/auth');
const createRateLimiter = require('../middleware/rateLimit');
const asyncHandler = require('../utils/asyncHandler');
const { sendMail, template, esc } = require('../utils/mailer');
const emailTemplate = require('../utils/emailTemplate');

const authLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 30 });
const otpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 });

const getResetSecret = () => {
  const secret = process.env.RESET_OTP_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('RESET_OTP_SECRET or JWT_SECRET must be configured');
  return secret;
};


const sign = (user) =>
  jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });

const payload = (user) => ({ id: user._id, email: user.email, role: user.role });

// Student registration (admins are created via `npm run seed`)


router.post('/register', authLimiter, asyncHandler(async (req, res) => {
  const { name, email, password, rollNumber, passingYear } = req.body;

  // 1. Validate required fields & types
  if (
    typeof name !== 'string' || !name.trim() ||
    typeof email !== 'string' || !email.trim() ||
    typeof password !== 'string' ||
    typeof rollNumber !== 'string' || !rollNumber.trim() ||
    passingYear === undefined || passingYear === null || passingYear === ''
  ) {
    return res.status(400).json({
      message: 'All fields are required'
    });
  }

  if (password.length < 6) {
    return res.status(400).json({
      message: 'Password must be at least 6 characters'
    });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const normalizedRollNumber = rollNumber.trim();

  if (!/^\d{11}$/.test(normalizedRollNumber)) {
    return res.status(400).json({
      message: 'Roll number must be exactly 11 digits'
    });
  }

  if (!/^\d{4}$/.test(String(passingYear).trim())) {
    return res.status(400).json({
      message: 'Valid passing year is required'
    });
  }

  // 2. Check existing email
  const existingUser = await User.findOne({ email: normalizedEmail });

  if (existingUser && existingUser.isVerified) {
    return res.status(409).json({
      message: 'Email already registered'
    });
  }

  // 3. Check existing roll number in both Student and User collections
  const existingStudent = await Student.findOne({ rollNumber: normalizedRollNumber });
  const existingRollUser = await User.findOne({
    rollNumber: normalizedRollNumber,
    ...(existingUser ? { _id: { $ne: existingUser._id } } : {}),
  });

  if (existingStudent || existingRollUser) {
    return res.status(409).json({
      message: 'Roll number already registered'
    });
  }

  // 4. Generate OTP
  const otp = crypto.randomInt(100000, 1000000).toString();
  const otpHash = await bcrypt.hash(otp, 10);

  let user = existingUser;
  const createdNewUser = !existingUser;

  try {
    // 5. Create or update unverified User
    if (existingUser) {
      existingUser.name = name.trim();
      existingUser.password = password;
      existingUser.rollNumber = normalizedRollNumber;
      existingUser.passingYear = Number(passingYear);
      await existingUser.save();
    } else {
      user = await User.create({
        name: name.trim(),
        email: normalizedEmail,
        password,
        rollNumber: normalizedRollNumber,
        passingYear: Number(passingYear),
        role: 'student',
        isVerified: false
      });
    }

    // 6. Save OTP
    await OtpVerification.findOneAndUpdate(
      { email: normalizedEmail },
      {
        email: normalizedEmail,
        otpHash,
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        attempts: 0
      },
      { upsert: true, new: true }
    );

    // 7. Send OTP email
    const emailRes = await sendMail({
      to: normalizedEmail,
      subject: 'Campus Placement Portal - Email Verification',
      text: `Hi ${name.trim()}, your OTP is ${otp}. It is valid for 5 minutes.`,
      html: template(
        `Welcome, ${esc(name.trim())}!`,
        `Your email verification OTP is <h2>${otp}</h2>
         <p>This OTP is valid for 5 minutes.</p>
         <p>Please do not share it with anyone.</p>`
      )
    });

    if (process.env.EMAIL_ENABLED === 'true' && !emailRes?.success) {
      throw new Error(emailRes?.error || 'Failed to send verification email');
    }

  } catch (error) {

    // 8. Rollback incomplete registration
    await OtpVerification.deleteOne({
      email: normalizedEmail
    });

    if (createdNewUser && user) {
      await User.findByIdAndDelete(user._id);
    }

    throw error;
  }

  // 9. Response
  res.status(201).json({
    success: true,
    message: 'Registration successful. OTP sent to your email.',
    email: normalizedEmail
  });
}));



router.post('/login', authLimiter, asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    return res.status(400).json({ message: 'Email and password are required' });
  }
  const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password');
  if (!user || !(await user.matchPassword(password))) {
    return res.status(401).json({ message: 'Invalid email or password' });
  }
  if (!user.isVerified) {
    return res.status(403).json({
      message: 'Please verify your email before logging in'
    });
  }
  res.json({ token: sign(user), user: payload(user) });
}));



router.post('/verify-otp', otpLimiter, asyncHandler(async (req, res) => {
  const { email, otp } = req.body;

  if (typeof email !== 'string' || !email.trim() || (typeof otp !== 'string' && typeof otp !== 'number')) {
    return res.status(400).json({
      message: 'Email and OTP are required'
    });
  }

  const normalizedEmail = email.toLowerCase().trim();

  const otpRecord = await OtpVerification.findOne({
    email: normalizedEmail
  });

  if (!otpRecord) {
    return res.status(404).json({
      message: 'OTP not found or expired'
    });
  }

  // Check expiry
  if (otpRecord.expiresAt <= new Date()) {
    await OtpVerification.deleteOne({
      email: normalizedEmail
    });

    return res.status(400).json({
      message: 'OTP has expired'
    });
  }

  // Check maximum attempts
  if (otpRecord.attempts >= 5) {
    await OtpVerification.deleteOne({
      email: normalizedEmail
    });

    return res.status(429).json({
      message: 'Too many attempts. Request a new OTP.'
    });
  }

  // Verify hashed OTP
  const isValid = await bcrypt.compare(
    String(otp).trim(),
    otpRecord.otpHash
  );

  if (!isValid) {
    await OtpVerification.updateOne(
      { _id: otpRecord._id },
      { $inc: { attempts: 1 } }
    );

    return res.status(401).json({
      message: 'Invalid OTP'
    });
  }

  // Find registered user
  const existingUser = await User.findOne({
    email: normalizedEmail
  });

  if (!existingUser) {
    return res.status(404).json({
      message: 'User not found'
    });
  }

  if (existingUser.isVerified) {
    return res.status(400).json({
      message: 'Email is already verified'
    });
  }

  // Validate temporary registration details
  if (!existingUser.name || !existingUser.rollNumber || !existingUser.passingYear) {
    return res.status(400).json({
      message: 'Registration details are incomplete. Please register again.'
    });
  }

  // Atomically claim verification so concurrent requests cannot both proceed
  const user = await User.findOneAndUpdate(
    { _id: existingUser._id, isVerified: false },
    { $set: { isVerified: true } },
    { new: true }
  );

  if (!user) {
    return res.status(400).json({
      message: 'Email is already verified'
    });
  }

  try {
    const existingStudent = await Student.findOne({
      rollNumber: user.rollNumber
    });

    if (existingStudent) {
      await User.updateOne({ _id: user._id }, { $set: { isVerified: false } });
      return res.status(409).json({
        message: 'This roll number is already registered'
      });
    }

    await Student.create({
      user: user._id,
      name: user.name,
      rollNumber: user.rollNumber,
      passingYear: user.passingYear
    });
  } catch (err) {
    await User.updateOne({ _id: user._id }, { $set: { isVerified: false } });
    throw err;
  }

  // Delete OTP after successful verification
  await OtpVerification.deleteOne({
    email: normalizedEmail
  });

  res.status(200).json({
    success: true,
    message: 'Email verified and student profile created successfully',
    token: sign(user),
    user: payload(user)
  });
}));




router.post('/resend-otp', otpLimiter, asyncHandler(async (req, res) => {
  const { email } = req.body;

  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({
      message: 'Email is required'
    });
  }

  const normalizedEmail = email.toLowerCase().trim();

  // Check whether user exists
  const user = await User.findOne({
    email: normalizedEmail
  });

  if (!user) {
    return res.status(404).json({
      message: 'User not found'
    });
  }

  if (user.isVerified) {
    return res.status(400).json({
      message: 'Email is already verified'
    });
  }

  // Generate new OTP
  const otp = crypto.randomInt(100000, 1000000).toString();

  // Hash OTP
  const otpHash = await bcrypt.hash(otp, 10);

  // Store new OTP with 5-minute expiry
  await OtpVerification.findOneAndUpdate(
    { email: normalizedEmail },
    {
      email: normalizedEmail,
      otpHash,
      expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      attempts: 0
    },
    { upsert: true, new: true }
  );

  // Send new OTP
  const emailRes = await sendMail({
    to: normalizedEmail,
    subject: 'Campus Placement Portal - New OTP',

    text: `Your new OTP is ${otp}. It is valid for 5 minutes.`,

    html: template(
      'Email Verification',
      `<h2>${otp}</h2>
       <p>Your new OTP is valid for 5 minutes.</p>
       <p>Please do not share it with anyone.</p>`
    )
  });

  if (process.env.EMAIL_ENABLED === 'true' && !emailRes?.success) {
    return res.status(502).json({
      message: emailRes?.error || 'Failed to send verification email. Please try again.'
    });
  }

  res.status(200).json({
    success: true,
    message: 'A new OTP has been sent to your email.'
  });
}));


router.get('/me', protect, (req, res) => res.json({ user: payload(req.user) }));

// forget password part

router.post("/forgot-password", otpLimiter, asyncHandler(async (req, res) => {
  if (typeof req.body.email !== "string" || !req.body.email.trim()) {
    return res.status(400).json({ message: "Email is required" });
  }
  const email = req.body.email.trim().toLowerCase();

  const user = await User.findOne({ email });

  if (!user) {
    return res.json({
      message: "If the account exists, an OTP will be sent."
    });
  }

  const otp = crypto.randomInt(100000, 1000000).toString();

  const otpHash = crypto
    .createHmac("sha256", getResetSecret())
    .update(otp)
    .digest("hex");

  await PasswordReset.findOneAndUpdate(
    { user: user._id },
    {
      otpHash,
      otpExpires: Date.now() + 5 * 60 * 1000,
      otpAttempts: 0
    },
    { upsert: true, new: true, runValidators: true }
  );

  const emailRes = await sendMail({
    to: user.email,
    subject: "Placement Hub - Password Reset OTP",

    text: `Your OTP is ${otp}. Valid for 5 minutes.`,

    html: emailTemplate.template(
      "Reset Your Password",
      `
      <p>You requested to reset your password.</p>
      <p>Your OTP is:</p>

      <h1 style="color:#4f46e5;letter-spacing:8px">
        ${esc(otp)}
      </h1>

      <p>This OTP is valid for <b>5 minutes</b>.</p>
    `
    )
  });

  if (process.env.EMAIL_ENABLED === 'true' && !emailRes?.success) {
    return res.status(502).json({
      message: emailRes?.error || 'Failed to send password reset email. Please try again.'
    });
  }

  res.json({
    message: "If the account exists, an OTP will be sent."
  });
}));

// reset-password 

router.post("/reset-password", otpLimiter, asyncHandler(async (req, res) => {

  const { email, otp, newPassword, confirmPassword } = req.body;

  if (
    typeof email !== "string" || !email.trim() ||
    (typeof otp !== "string" && typeof otp !== "number") ||
    typeof newPassword !== "string" ||
    typeof confirmPassword !== "string"
  ) {
    return res.status(400).json({
      message: "All fields are required"
    });
  }

  if (newPassword !== confirmPassword) {
    return res.status(400).json({
      message: "Passwords do not match"
    });
  }

  if (newPassword.length < 8) {
    return res.status(400).json({
      message: "Password must be at least 8 characters"
    });
  }

  // Find user
  const user = await User.findOne({
    email: email.trim().toLowerCase()
  });

  if (!user) {
    return res.status(400).json({
      message: "Invalid reset request"
    });
  }

  // Find password reset record
  const reset = await PasswordReset.findOne({
    user: user._id
  });

  if (!reset || !reset.otpHash || !reset.otpExpires) {
    return res.status(400).json({
      message: "Invalid or expired OTP"
    });
  }

  // Check OTP expiry
  if (reset.otpExpires <= Date.now()) {
    return res.status(400).json({
      message: "OTP expired"
    });
  }

  // Check maximum attempts
  if (reset.otpAttempts >= 5) {
    return res.status(429).json({
      message: "Too many attempts"
    });
  }

  // Hash entered OTP
  const enteredHash = crypto
    .createHmac("sha256", getResetSecret())
    .update(String(otp).trim())
    .digest("hex");

  // Verify OTP safely
  const enteredBuf = Buffer.from(enteredHash, "hex");
  const storedBuf = Buffer.from(reset.otpHash, "hex");
  const valid =
    enteredBuf.length === storedBuf.length &&
    crypto.timingSafeEqual(enteredBuf, storedBuf);

  if (!valid) {
    await PasswordReset.updateOne(
      { _id: reset._id },
      { $inc: { otpAttempts: 1 } }
    );

    return res.status(400).json({
      message: "Incorrect OTP"
    });
  }

  // Update password
  user.password = newPassword;
  await user.save();

  // Delete OTP reset record
  await PasswordReset.deleteOne({
    _id: reset._id
  });

  res.json({
    message: "Password reset successfully"
  });


}));







module.exports = router;
