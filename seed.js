// Creates the first admin account: npm run seed
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('./models/User');

(async () => {
  try {
    if (!process.env.MONGO_URI) {
      throw new Error('MONGO_URI is missing. Check your .env file.');
    }

    await mongoose.connect(process.env.MONGO_URI);
    const email = (process.env.ADMIN_EMAIL || 'admin@college.edu').toLowerCase().trim();
    const exists = await User.findOne({ email });
    if (exists) {
      if (!exists.isVerified) {
        exists.isVerified = true;
        await exists.save();
        console.log('Existing admin verified:', email);
      } else {
        console.log('Admin already exists:', email);
      }
    } else {
      await User.create({
        email,
        password: process.env.ADMIN_PASSWORD || 'Admin@123',
        role: 'admin',
        isVerified: true,
      });
      console.log('Admin created:', email);
    }
  } catch (error) {
    console.error('Seed failed:', error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
})();
