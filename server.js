
require("dotenv").config();
const express = require("express");
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const morgan = require('morgan');

const mongoose = require('mongoose');
const connectDB = require('./config/db');
const { notFound, errorHandler } = require('./middleware/error');
const { expireJobs } = require('./utils/deadlineGuard');
const adminCompanyAlert = require('./routes/companyAlert');
const { startCompanyAlertScheduler } = adminCompanyAlert;

// Ensure upload dirs exist
fs.mkdirSync(path.join(__dirname, 'uploads', 'resumes'), { recursive: true });
fs.mkdirSync(path.join(__dirname, 'uploads', 'excel'), { recursive: true });

const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const app = express();
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      return cb(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);
app.use(express.json());
app.use(morgan('dev'));

app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use('/api/auth',          require('./routes/auth'));
app.use('/api/students',      require('./routes/students'));
app.use('/api/companies',     require('./routes/companies'));
app.use('/api/jobs',          require('./routes/jobs'));
app.use('/api/applications',  require('./routes/applications'));
app.use('/api/interviews',    require('./routes/interviews'));
app.use('/api/results',       require('./routes/results'));
app.use('/api/notifications', require('./routes/notifications'));

app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/bulk', require('./routes/bulkOps'));
app.use('/api/admin', adminCompanyAlert);


app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;

let server;
let expireInterval;

const startServer = async () => {
  try {
    await connectDB();

    startCompanyAlertScheduler();
    // Run initial deadline expiry sweep
    await expireJobs();
    // Sweep every 10 minutes
    expireInterval = setInterval(expireJobs, 10 * 60 * 1000);

    server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  } catch (error) {
    console.error('Server startup failed:', error.message);
    process.exit(1);
  }
};

const shutdown = async (signal) => {
  console.log(`${signal} received. Shutting down gracefully...`);
  if (expireInterval) clearInterval(expireInterval);
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.disconnect();
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startServer();

