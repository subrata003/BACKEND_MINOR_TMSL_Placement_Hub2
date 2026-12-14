const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');

// Verifies the JWT and attaches the user to req.user
const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Please login first' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.id || decoded._id || decoded.userId;

    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(401).json({ message: 'Invalid token payload' });
    }

    const user = await User.findById(userId).select('-password');
    if (!user) {
      return res.status(401).json({ message: 'User no longer exists' });
    }

    if (!user.isVerified) {
      return res.status(403).json({ message: 'Please verify your email before continuing' });
    }

    req.user = user;
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
};

exports.protect = authenticate;
exports.authenticate = authenticate;

// Authorization middleware
exports.authorize = (...roles) => (req, res, next) => {

  if (!req.user) {
    return res.status(401).json({
      message: 'Please login first'
    });
  }

  if (!roles.includes(req.user.role)) {
    return res.status(403).json({
      message: 'Access denied'
    });
  }

  next();
};
