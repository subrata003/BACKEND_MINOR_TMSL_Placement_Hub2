const Interview = require('../models/Interview');

/**
 * Formats a Date or YYYY-MM-DD string to 'YYYY-MM-DD' in UTC.
 */
const toDayKey = (value) => {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
};

/**
 * Validates that an interview date is strictly after:
 * 1. The job's application deadline
 * 2. Any earlier round's scheduled interview date (for roundNumber > 1)
 *
 * Returns an error message string if invalid, or null if valid.
 */
exports.validateInterviewDate = async ({
  date,
  job,
  roundNumber = 1,
  applicationId = null,
  applicationIds = null,
}) => {
  const ivDay = toDayKey(date);
  if (!ivDay) return 'Valid interview date is required';

  const deadlineDay = toDayKey(job?.deadline);
  if (deadlineDay && ivDay <= deadlineDay) {
    return `Interview date must be after the job application deadline (${deadlineDay})`;
  }

  const roundNum = Number(roundNumber) || 1;
  if (roundNum > 1) {
    const query = {
      roundNumber: { $lt: roundNum },
      status: 'Scheduled',
    };
    if (applicationId) {
      query.application = applicationId;
    } else if (Array.isArray(applicationIds) && applicationIds.length) {
      query.application = { $in: applicationIds };
    } else if (job?._id) {
      query.job = job._id;
    }

    const prevInterviews = await Interview.find(query)
      .select('roundNumber date')
      .sort({ date: -1 })
      .lean();

    if (prevInterviews.length) {
      let latestPrevDay = null;
      let latestPrevRound = null;
      for (const prev of prevInterviews) {
        const dKey = toDayKey(prev.date);
        if (dKey && (!latestPrevDay || dKey > latestPrevDay)) {
          latestPrevDay = dKey;
          latestPrevRound = prev.roundNumber;
        }
      }
      if (latestPrevDay && ivDay <= latestPrevDay) {
        return `Round ${roundNum} interview date must be after Round ${latestPrevRound} date (${latestPrevDay})`;
      }
    }
  }

  return null;
};

exports.toDayKey = toDayKey;
