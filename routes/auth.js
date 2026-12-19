const router = require('express').Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Student = require('../models/Student');
const OtpVerification = require('../models/OtpVerification');
const PasswordReset = require('../models/PasswordReset');
const { protect } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { sendMail, template, esc } = require('../utils/mailer');
const emailTemplate = require('../utils/emailTemplate');

const getResetSecret = () => {
  const secret = process.env.RESET_OTP_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('RESET_OTP_SECRET or JWT_SECRET must be configured');
  return secret;
};


const sign = (user) =>
  jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });

const payload = (user) => ({ id: user._id, email: user.email, role: user.role });

// Student registration (admins are created via `npm run seed`)


router.post('/register', asyncHandler(async (req, res) => {
  const { name, email, password, rollNumber, passingYear } = req.body;

  // 1. Validate required fields
  if (!name || !email || !password || !rollNumber || !passingYear) {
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

  if (!/^\d{4}$/.test(String(passingYear))) {
    return res.status(400).json({
      message: 'Valid passing year is required'
    });
  }

  // 2. Check existing email
  const existingUser = await User.findOne({
    email: normalizedEmail
  });

  if (existingUser) {
    return res.status(409).json({
      message: 'Email already registered'
    });
  }

  // 3. Check existing roll number
  const existingStudent = await Student.findOne({
    rollNumber: normalizedRollNumber
  });

  if (existingStudent) {
    return res.status(409).json({
      message: 'Roll number already registered'
    });
  }

  // 4. Generate OTP
  const otp = crypto.randomInt(100000, 1000000).toString();
  const otpHash = await bcrypt.hash(otp, 10);

  let user;

  try {
    // 5. Create only an unverified User
    user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      password,
      rollNumber: normalizedRollNumber,
      passingYear: Number(passingYear),
      role: 'student',
      isVerified: false
    });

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

    if (user) {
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



router.post('/login', asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });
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



router.post('/verify-otp', asyncHandler(async (req, res) => {
  const { email, otp } = req.body;

  if (!email || !otp) {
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
    String(otp),
    otpRecord.otpHash
  );

  if (!isValid) {
    otpRecord.attempts++;
    await otpRecord.save();

    return res.status(401).json({
      message: 'Invalid OTP'
    });
  }

  // Find registered user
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

  // Validate temporary registration details
  if (!user.name || !user.rollNumber || !user.passingYear) {
    return res.status(400).json({
      message: 'Registration details are incomplete. Please register again.'
    });
  }

  // Create Student profile only after successful OTP verification
  const existingStudent = await Student.findOne({
    rollNumber: user.rollNumber
  });

  if (existingStudent) {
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

  // Mark user as verified
  user.isVerified = true;
  await user.save();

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




router.post('/resend-otp', asyncHandler(async (req, res) => {
  const { email } = req.body;

  if (!email) {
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
  await sendMail({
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

  res.status(200).json({
    success: true,
    message: 'A new OTP has been sent to your email.'
  });
}));


router.get('/me', protect, (req, res) => res.json({ user: payload(req.user) }));

// forget password part


router.post("/forgot-password", asyncHandler(async (req, res) => {

  if (!req.body.email) {
    return res.status(400).json({
      message: "Email is required"
    });
  }

  const email = String(req.body.email).trim().toLowerCase();

  const user = await User.findOne({ email });

  const genericMessage =
    "If the account exists, an OTP will be sent.";

  if (!user) {
    return res.json({
      message: genericMessage
    });
  }

  // Generate OTP
  const otp = crypto.randomInt(100000, 1000000).toString();

  const otpHash = crypto
    .createHmac("sha256", getResetSecret())
    .update(otp)
    .digest("hex");

  // Generate temporary reset session token
  const resetSessionToken = crypto.randomBytes(32).toString("hex");

  // Hash temporary token before storing in database
  const resendSessionTokenHash = crypto
    .createHash("sha256")
    .update(resetSessionToken)
    .digest("hex");

  

  const now = new Date();

   await PasswordReset.findOneAndUpdate(
    { user: user._id },
    {
      $set: {
        otpHash,
        otpExpires: new Date(Date.now() + 5 * 60 * 1000),
        otpAttempts: 0,

        resetTokenHash: null,
        resetTokenExpires: null,

        lastOtpSentAt: now,
        resendCount: 0,
        resendWindowStartedAt: now,

        resendSessionTokenHash,
        resendSessionTokenExpires: new Date(
          Date.now() + 60 * 60 * 1000
        )
      }
    },
    {
      upsert: true,
      new: true,
      runValidators: true
    }
  );

  


  await sendMail({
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

  res.json({
    success: true,
    message: genericMessage,
    resetSessionToken
  });

}));


// reset-password 

router.post("/reset-password", asyncHandler(async (req, res) => {

  const { email, otp, newPassword, confirmPassword } = req.body;

  if (!email || !otp || !newPassword || !confirmPassword) {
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
    reset.otpAttempts += 1;
    await reset.save();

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


//resend-reset-otp

router.post("/resend-reset-otp", asyncHandler(async (req, res) => {

  const { resetSessionToken } = req.body;

  if (!resetSessionToken) {
    return res.status(400).json({
      message: "Reset session token is required"
    });
  }


  const tokenHash = crypto
    .createHash("sha256")
    .update(resetSessionToken)
    .digest("hex");



  //  Find reset record using token hash
  const reset = await PasswordReset.findOne({
    resendSessionTokenHash: tokenHash
  });

 

  if (!reset) {
    return res.status(400).json({
      message: "Invalid reset session"
    });
  }

  const now = Date.now();

  //  Check temporary token expiry
  if (
    !reset.resendSessionTokenExpires ||
    reset.resendSessionTokenExpires.getTime() <= now
  ) {
    return res.status(400).json({
      message: "Reset session expired. Please request a new OTP."
    });
  }

  //  Find associated user
  const user = await User.findById(reset.user);

  if (!user) {
    return res.status(404).json({
      message: "User not found"
    });
  }

  //  Check 10-second resend cooldown
  if (
    reset.lastOtpSentAt &&
    now - new Date(reset.lastOtpSentAt).getTime() < 10 * 1000
  ) {

    const remainingSeconds = Math.ceil(
      (10 * 1000 -
        (now - new Date(reset.lastOtpSentAt).getTime())) / 1000
    );

    return res.status(429).json({
      message: `Please wait ${remainingSeconds} seconds before requesting another OTP.`,
      retryAfterSeconds: remainingSeconds
    });
  }

  //  Check one-hour resend window
  const oneHour = 60 * 60 * 1000;

  if (
    !reset.resendWindowStartedAt ||
    now - new Date(reset.resendWindowStartedAt).getTime() >= oneHour
  ) {
    reset.resendCount = 0;
    reset.resendWindowStartedAt = new Date(now);
  }

  //  Maximum 3 resend requests per hour
  if (reset.resendCount >= 3) {
    return res.status(429).json({
      message: "Maximum resend limit reached. Please try again after one hour."
    });
  }

  //  Generate new OTP
  const otp = crypto.randomInt(100000, 1000000).toString();

  const otpHash = crypto
    .createHmac("sha256", getResetSecret())
    .update(otp)
    .digest("hex");

  //  Replace previous OTP
  reset.otpHash = otpHash;
  reset.otpExpires = new Date(now + 5 * 60 * 1000);
  reset.otpAttempts = 0;

  reset.lastOtpSentAt = new Date(now);
  reset.resendCount += 1;

  // Clear previous reset authorization
  reset.resetTokenHash = null;
  reset.resetTokenExpires = null;

  await reset.save();

  //  Send new OTP
  await sendMail({
    to: user.email,
    subject: "Placement Hub - New Password Reset OTP",

    text: `Your new OTP is ${otp}. Valid for 5 minutes.`,

    html: emailTemplate.template(
      "Your New Password Reset OTP",
      `
      <p>You requested a new password reset OTP.</p>
      <p>Your new OTP is:</p>

      <h1 style="color:#4f46e5;letter-spacing:8px">
        ${esc(otp)}
      </h1>

      <p>This OTP is valid for <b>5 minutes</b>.</p>
      <p>Your previous OTP is no longer valid.</p>
    `
    )
  });



  res.json({
    success: true,
    message: "A new OTP has been sent to your registered email."
  });

}));








module.exports = router;
