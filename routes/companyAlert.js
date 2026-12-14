
const express = require('express');
const cron = require('node-cron');

const router = express.Router();

const Job = require('../models/Job');
const Notification = require('../models/Notification');
const User = require('../models/User');
const CompanyAlert = require('../models/CompanyAlert');

const {
  protect,
  authorize
} = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');

const {
  sendMail,
  companyActivityAlertTemplate
} = require('../utils/mailer');


// Helper: Get month date range
const getMonthRange = (year, month) => {
  return {
    start: new Date(year, month, 1),
    end: new Date(year, month + 1, 1)
  };
};


let isCheckingAlerts = false;

// Main function: Compare company activity
const checkCompanyAlerts = async () => {
  if (isCheckingAlerts) {
    return {
      skipped: true,
      message: 'Company alert check already in progress',
    };
  }
  isCheckingAlerts = true;
  try {

  const now = new Date();

  const currentYear = now.getFullYear();
  const previousYear = currentYear - 1;

  const alertsSent = [];
  const skippedCompanies = [];
  const failedEmails = [];

  // Reusable comparison function
  const compareCompanies = async ({
    alertKey,
    alertType,
    sourceStart,
    sourceEnd,
    targetStart,
    targetEnd,
    getReminderDate,

    previousYear: comparisonPreviousYear = previousYear,
    currentYear: comparisonCurrentYear = currentYear,

    previousMonth = null,
    currentMonth = null
  }) => {

    // Find companies active in the source period
    const previousCompanies = await Job.aggregate([
      {
        $match: {
          createdAt: {
            $gte: sourceStart,
            $lt: sourceEnd
          }
        }
      },
      {
        $group: {
          _id: '$company',
          lastJobDate: { $max: '$createdAt' },
          totalJobs: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'companies',
          localField: '_id',
          foreignField: '_id',
          as: 'companyInfo'
        }
      },
      {
        $unwind: {
          path: '$companyInfo',
          preserveNullAndEmptyArrays: true
        }
      },
      {
        $project: {
          companyId: '$_id',
          companyName: '$companyInfo.name',
          lastJobDate: 1,
          totalJobs: 1
        }
      }
    ]);

    for (const company of previousCompanies) {

      // Check whether company was active in target period
      const currentJobs = await Job.find({
        company: company.companyId,
        createdAt: {
          $gte: targetStart,
          $lt: targetEnd
        }
      }).select('company createdAt');

      if (currentJobs.length > 0) {
        skippedCompanies.push({
          companyName: company.companyName,
          alertType,
          reason: 'Company already posted a job in target period'
        });

        continue;
      }

      // Check grace period
      const reminderDate = getReminderDate(company.lastJobDate);

      if (now < reminderDate) {
        skippedCompanies.push({
          companyName: company.companyName,
          alertType,
          reason: 'Grace period has not completed',
          reminderDate
        });

        continue;
      }

      // Check existing alert
      const alert = await CompanyAlert.findOneAndUpdate(
        {
          company: company.companyId,
          alertKey
        },
        {
          $setOnInsert: {
            alertType,

            previousYear: comparisonPreviousYear,
            currentYear: comparisonCurrentYear,

            previousMonth,
            currentMonth,

            emailSent: false
          }
        },
        {
          upsert: true,
          new: true,
          setDefaultsOnInsert: true
        }
      );

      if (alert.emailSent) {
        skippedCompanies.push({
          companyName: company.companyName,
          alertType,
          reason: 'Alert already sent'
        });

        continue;
      }

      // Company name
      const companyName = company.companyName || 'Unknown Company';
      
      // Create notification message
      const notificationMessage =
        `${companyName} has not posted any jobs in the target period. ` +
        `Comparison Type: ${alertType}. ` +
        `Previous Jobs: ${company.totalJobs}. ` +
        `Last Job Date: ${company.lastJobDate
          ? company.lastJobDate.toDateString()
          : 'Not available'
        }. ` +
        `Reminder Date: ${reminderDate.toDateString()}. ` +
        `Please contact this company for an update.`;

      // Find admin users
      const admins = await User.find({ role: 'admin' }).select('_id email');
      const recipientEmail =
        process.env.ADMIN_EMAIL ||
        admins.map((a) => a.email).filter(Boolean).join(',');

      let emailOk = process.env.EMAIL_ENABLED !== 'true';
      let emailError = null;

      if (process.env.EMAIL_ENABLED === 'true' && recipientEmail) {
        const result = await sendMail({
          to: recipientEmail,
          subject: `${alertType}: ${companyName}`,
          html: companyActivityAlertTemplate({
            companyName,
            alertType,
            totalJobs: company.totalJobs,
            lastJobDate: company.lastJobDate
              ? company.lastJobDate.toDateString()
              : 'Not available',
            reminderDate: reminderDate.toDateString()
          })
        });
        emailOk = Boolean(result?.success);
        emailError = result?.error || null;
      }

      if (emailOk) {
        // Create dashboard notifications only once when alert succeeds
        if (admins.length > 0) {
          await Notification.insertMany(
            admins.map((admin) => ({
              user: admin._id,
              title: 'Company Activity Alert',
              message: notificationMessage
            }))
          );
        }

        alert.emailSent = true;
        alert.sentAt = new Date();
        await alert.save();

        alertsSent.push({
          companyName,
          alertType,
          totalJobs: company.totalJobs,
          status: process.env.EMAIL_ENABLED === 'true' ? 'Email & notification sent' : 'Dashboard notification sent'
        });
      } else {
        failedEmails.push({
          companyName,
          alertType,
          error: emailError || 'Email sending failed'
        });
      }
    }

    return previousCompanies.length;
  };


  // =========================================
  // FEATURE 1: YEAR-WISE COMPARISON
  // Previous year vs Current year
  // =========================================

  const yearlyCount = await compareCompanies({

    alertType: 'YEAR_WISE',

    alertKey: `YEAR_WISE-${previousYear}-${currentYear}`,

    previousYear,
    currentYear,

    previousMonth: null,
    currentMonth: null,

    sourceStart: new Date(previousYear, 0, 1),
    sourceEnd: new Date(currentYear, 0, 1),

    targetStart: new Date(currentYear, 0, 1),
    targetEnd: new Date(currentYear + 1, 0, 1),

    getReminderDate: (lastJobDate) => {
      const date = new Date(lastJobDate);

      date.setFullYear(currentYear);
      date.setDate(date.getDate() + 7); // 7 days grace period

      return date;
    }

  });


  // =========================================
  // FEATURE 2: SAME MONTH LAST YEAR VS THIS YEAR
  // Example: October 2025 vs October 2026
  // =========================================

  // Compare the last completed month
  const targetMonthDate = new Date(
    currentYear,
    now.getMonth() - 1,
    1
  );

  const targetMonthYear = targetMonthDate.getFullYear();
  const targetMonth = targetMonthDate.getMonth();

  const previousMonthYear = targetMonthYear - 1;

  const sourceMonthRange = getMonthRange(
    previousMonthYear,
    targetMonth
  );

  const targetMonthRange = getMonthRange(
    targetMonthYear,
    targetMonth
  );

  // Allow 7 days after the target month ends (Grace Period)
  const monthlyReminderDate = new Date(
    targetMonthRange.end.getTime() + 7 * 24 * 60 * 60 * 1000
  );

  // same month last year vs this year
  const sameMonthCount = await compareCompanies({

    alertType: 'SAME_MONTH_YEAR_WISE',

    alertKey: `SAME_MONTH-${targetMonthYear}-${targetMonth + 1}`,

    previousYear: previousMonthYear,
    currentYear: targetMonthYear,

    previousMonth: targetMonth + 1,
    currentMonth: targetMonth + 1,

    sourceStart: sourceMonthRange.start,
    sourceEnd: sourceMonthRange.end,

    targetStart: targetMonthRange.start,
    targetEnd: targetMonthRange.end,

    getReminderDate: () => monthlyReminderDate

  });


  // =========================================
  // FEATURE 3: PREVIOUS MONTH VS CURRENT MONTH
  // Example: September 2026 vs October 2026
  // =========================================

  const previousMonthDate = new Date(
    targetMonthYear,
    targetMonth - 1,
    1
  );

  const previousMonthRange = getMonthRange(
    previousMonthDate.getFullYear(),
    previousMonthDate.getMonth()
  );

  const monthOverMonthReminderDate = monthlyReminderDate;

  const monthOverMonthCount = await compareCompanies({

    alertType: 'MONTH_OVER_MONTH',

    alertKey: `MONTH_COMPARISON-${targetMonthYear}-${previousMonthDate.getMonth() + 1}-${targetMonth + 1}`,

    previousYear: previousMonthDate.getFullYear(),
    currentYear: targetMonthYear,

    previousMonth: previousMonthDate.getMonth() + 1,
    currentMonth: targetMonth + 1,

    sourceStart: previousMonthRange.start,
    sourceEnd: previousMonthRange.end,

    targetStart: targetMonthRange.start,
    targetEnd: targetMonthRange.end,

    getReminderDate: () => monthOverMonthReminderDate

  });


  // Final response
  return {
    success: true,
    message: 'Company alert checking completed',

    currentYear,
    previousYear,

    monthlyComparison: {
      targetMonth: targetMonth + 1,
      targetYear: targetMonthYear,
      sameMonthCompaniesChecked: sameMonthCount,
      monthOverMonthCompaniesChecked: monthOverMonthCount
    },

    yearlyCompaniesChecked: yearlyCount,

    totalAlertsSent: alertsSent.length,

    alertsSent,
    skippedCompanies,
    failedEmails
  };
  } finally {
    isCheckingAlerts = false;
  }
};


// =========================================
// MANUAL ADMIN API
// =========================================

router.post(
  '/check-company-alerts',
  protect,
  authorize('admin'),
  asyncHandler(async (req, res) => {

    const result = await checkCompanyAlerts();

    res.status(200).json(result);

  })
);


// =========================================
// AUTOMATIC NODE-CRON SCHEDULER
// =========================================

const startCompanyAlertScheduler = () => {

  cron.schedule(
    '0 9 * * *',  // 9:00 AM daily
    async () => {

      console.log('Company alert cron started');

      
      try {

        const result = await checkCompanyAlerts();

        console.log('Company alert cron completed');
        console.log(result);

      } catch (error) {

        console.error('Company alert cron error:', error);

      }

    },
    {
      timezone: 'Asia/Kolkata'
    }
  );

  console.log('Company alert scheduler started at 9 AM');
};


// Export router and scheduler
module.exports = router;
module.exports.startCompanyAlertScheduler = startCompanyAlertScheduler;
