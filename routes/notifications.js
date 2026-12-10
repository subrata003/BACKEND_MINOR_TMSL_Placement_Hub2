const router = require('express').Router();
const Notification = require('../models/Notification');
const { protect, authorize } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');

router.use(protect);

router.get('/', asyncHandler(async (req, res) => {
  const items = await Notification.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(50);
  res.json({ items, unread: items.filter((n) => !n.read).length });
}));

router.patch('/read-all', asyncHandler(async (req, res) => {
  await Notification.updateMany({ user: req.user._id, read: false }, { read: true });
  res.json({ message: 'All marked as read' });
}));

const getAdminAlertNotifications = asyncHandler(async (req, res) => {
  const notifications = await Notification.find({
    user: req.user._id,
  }).sort({ createdAt: -1 });

  const unreadCount = await Notification.countDocuments({
    user: req.user._id,
    read: false,
  });

  res.status(200).json({
    success: true,
    unreadCount,
    notifications,
  });
});

router.get('/alter-notifications', authorize('admin'), getAdminAlertNotifications);
router.get('/alert-notifications', authorize('admin'), getAdminAlertNotifications);

module.exports = router;
