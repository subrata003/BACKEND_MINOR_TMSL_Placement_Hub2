/**
 * bulkOps.js — All bulk round-management operations
 *
 * GET  /api/bulk/stats/:jobId              Job + round stats
 * POST /api/bulk/assign-round1             Bulk-assign all applied → Round 1 (+ optional interview details)
 * POST /api/bulk/preview-shortlist         Parse Excel, preview (no DB write)
 * POST /api/bulk/confirm-shortlist         Advance matched → next round + auto-reject rest
 * POST /api/bulk/schedule-interviews       Bulk schedule interviews + notify
 * POST /api/bulk/preview-company-select    Parse company Excel, preview final selection
 * POST /api/bulk/confirm-company-select    Finalise selection + auto-reject rest + Result records + lock job
 * POST /api/bulk/retry-result-emails       Retry failed emails from final result declaration
 * POST /api/bulk/reopen-results            Reopen result workflow with audit history
 * GET  /api/bulk/template/:type            Download Excel template
 */

const router   = require('express').Router();
const mongoose = require('mongoose');
const fs       = require('fs');
const XLSX     = require('xlsx');

const Application = require('../models/Application');
const Student     = require('../models/Student');
const Job         = require('../models/Job');
const Interview   = require('../models/Interview');
const Result      = require('../models/Result');
const { validateInterviewDate, toDayKey } = require('../utils/interviewDateGuard');
const User        = require('../models/User');

const { protect, authorize } = require('../middleware/auth');
const asyncHandler           = require('../utils/asyncHandler');
const uploadExcel            = require('../middleware/uploadExcel');
const notify                 = require('../utils/notify');
const {
  sendMailBatch,
  interviewNotificationTemplate,
  roundRejectionTemplate,
  finalResultTemplate,
  companySelectionTemplate,
} = require('../utils/mailer');

router.use(protect, authorize('admin'));

// ─── Helpers ──────────────────────────────────────────────────────
/** Parse roll-number column of an Excel/CSV file; returns array of string values */
function parseRollNumbers(filePath) {
  const workbook = XLSX.readFile(filePath);
  const sheet    = workbook.Sheets[workbook.SheetNames[0]];
  const rows     = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (!rows.length) return [];

  const header = rows[0].map((h) => String(h).toLowerCase().replace(/[\s_\-]/g, ''));
  const colIdx = (() => {
    const i = header.findIndex((h) => ['rollno', 'rollnumber', 'roll', 'enrollmentno', 'studentroll'].includes(h));
    return i >= 0 ? i : 0;
  })();

  return rows
    .map((r) => String(r[colIdx] ?? '').trim())
    .filter((v) => v && !/^[a-zA-Z]/.test(v));
}

function fmt12h(time) {
  if (!time || !time.includes(':')) return time || '';
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

const TERMINAL = ['Rejected', 'Withdrawn', 'Selected'];

/** Run an async function inside a MongoDB transaction if supported, falling back on standalone servers */
async function withOptionalTransaction(fn) {
  const session = await mongoose.startSession();
  try {
    let result;
    try {
      await session.withTransaction(async () => {
        result = await fn(session);
      });
    } catch (txErr) {
      // Standalone MongoDB instances don't support replica-set transactions
      if (txErr.codeName === 'IllegalOperation' || /replica set|transaction/i.test(txErr.message)) {
        result = await fn(null);
      } else {
        throw txErr;
      }
    }
    return result;
  } finally {
    session.endSession();
  }
}

/** Build Interview document payload from request details */
function buildInterviewPayload(d, appId, studentId, jobId, roundNumber) {
  const isOnline = d.mode === 'Online';
  return {
    application: appId,
    student:     studentId,
    job:         jobId,
    roundNumber: Number(roundNumber),
    roundName:   d.roundName || `Round ${roundNumber}`,
    date:        new Date(d.date),
    time:        d.time,
    endTime:     d.endTime || '',
    mode:        d.mode,
    meetingPlatform:     isOnline ? (d.meetingPlatform || 'Google Meet') : '',
    meetingLink:         isOnline ? (d.meetingLink || '') : '',
    meetingInstructions: isOnline ? (d.meetingInstructions || '') : '',
    venue:               isOnline ? (d.meetingLink || '') : (d.venue || ''),
    buildingRoom:        !isOnline ? (d.buildingRoom || '') : '',
    completeAddress:     !isOnline ? (d.completeAddress || '') : '',
    reportingTime:       !isOnline ? (d.reportingTime || '') : '',
    venueInstructions:   !isOnline ? (d.venueInstructions || '') : '',
    whatWillHappen:         d.whatWillHappen || '',
    description:            d.description || '',
    topics:                 d.topics || '',
    additionalInstructions: d.additionalInstructions || '',
  };
}

// ─────────────────────────────────────────────────────────────────
// GET /api/bulk/stats/:jobId
// ─────────────────────────────────────────────────────────────────
router.get('/stats/:jobId', asyncHandler(async (req, res) => {
  const job = await Job.findById(req.params.jobId).populate('company', 'name');
  if (!job) return res.status(404).json({ message: 'Job not found' });

  const [allApps, scheduledInterviews] = await Promise.all([
    Application.find({ job: req.params.jobId }),
    Interview.find({ job: req.params.jobId, status: 'Scheduled' }).select('roundNumber date').lean(),
  ]);

  const roundCounts = {};
  allApps.forEach((a) => { roundCounts[a.currentRound] = (roundCounts[a.currentRound] || 0) + 1; });

  const roundDates = {};
  scheduledInterviews.forEach((iv) => {
    const day = toDayKey(iv.date);
    if (day && (!roundDates[iv.roundNumber] || day > roundDates[iv.roundNumber])) {
      roundDates[iv.roundNumber] = day;
    }
  });

  const maxRound         = allApps.reduce((m, a) => Math.max(m, a.currentRound), 0);
  const assignedToRound1 = allApps.filter((a) => a.currentRound >= 1).length;
  const totalSelected    = allApps.filter((a) => a.status === 'Selected').length;
  const totalRejected    = allApps.filter((a) => a.status === 'Rejected').length;

  res.json({
    job: {
      _id: job._id, title: job.title, company: job.company,
      deadline: job.deadline,
      resultDeclared: job.resultDeclared, resultDeclaredAt: job.resultDeclaredAt,
    },
    totalApplicants: allApps.length,
    assignedToRound1,
    maxRound,
    totalSelected,
    totalRejected,
    roundCounts,
    roundDates,
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/assign-round1
// Body: { jobId, interviewDetails? }
// ─────────────────────────────────────────────────────────────────
router.post('/assign-round1', asyncHandler(async (req, res) => {
  const { jobId, interviewDetails } = req.body;
  if (!jobId) return res.status(400).json({ message: 'jobId is required' });

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job)               return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Results declared. Job is locked.' });

  const dateError = await validateInterviewDate({
    date,
    job,
    roundNumber,
    applicationIds,
  });
  if (dateError) {
    return res.status(400).json({ message: dateError });
  }

  if (interviewDetails) {
    if (!interviewDetails.roundName || !interviewDetails.date || !interviewDetails.time || !interviewDetails.mode) {
      return res.status(400).json({ message: 'Round title, date, start time and mode are required.' });
    }
    if (interviewDetails.mode === 'Online' && !interviewDetails.meetingLink?.trim()) {
      return res.status(400).json({ message: 'Meeting link is required for Online mode.' });
    }
    if (interviewDetails.mode === 'Offline' && !interviewDetails.venue?.trim()) {
      return res.status(400).json({ message: 'Interview venue is required for Offline mode.' });
    }
    const dateError = await validateInterviewDate({
      date: interviewDetails.date,
      job,
      roundNumber: 1,
    });
    if (dateError) {
      return res.status(400).json({ message: dateError });
    }
  }

  const eligible = await Application.find({
    job: jobId, currentRound: 0, status: { $in: ['Applied', 'Under Review'] },
  }).populate('student', 'user name rollNumber');

  if (!eligible.length) {
    return res.json({ message: 'No eligible applications to assign.', updated: 0 });
  }

  const nextAppStatus = interviewDetails ? 'Interview Scheduled' : 'Shortlisted';
  const bulkOps = eligible.map((app) => ({
    updateOne: {
      filter: { _id: app._id },
      update: {
        $set: { currentRound: 1, status: nextAppStatus },
        $push: {
          history:      { status: nextAppStatus, at: new Date() },
          roundHistory: { round: 1, assignedAt: new Date(), note: interviewDetails ? `Round 1 scheduled: ${interviewDetails.roundName}` : 'Bulk assigned to Round 1' },
        },
      },
    },
  }));
  const result = await Application.bulkWrite(bulkOps, { ordered: false });

  if (interviewDetails) {
    const ivDocs = eligible.map((app) =>
      buildInterviewPayload(interviewDetails, app._id, app.student._id, job._id, 1)
    );
    try { await Interview.insertMany(ivDocs, { ordered: false }); }
    catch (_) { /* skip duplicates */ }

    const displayDate = new Date(interviewDetails.date).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
    const displayTime = fmt12h(interviewDetails.time);
    const displayEnd  = interviewDetails.endTime ? fmt12h(interviewDetails.endTime) : '';
    const portalUrl   = process.env.CLIENT_URL || 'http://localhost:5173';
    const mailMsgs    = [];

    for (const app of eligible) {
      if (app.student?.user) {
        const shortMsg = `Round 1 (${interviewDetails.roundName}) for ${job.title} at ${job.company.name} is scheduled on ${displayDate} at ${displayTime} (${interviewDetails.mode}).`;
        await notify(app.student.user, `Round 1 Scheduled — ${interviewDetails.roundName}`, shortMsg, { sendEmail: false });
        const userDoc = await User.findById(app.student.user).select('email');
        if (userDoc?.email) {
          mailMsgs.push({
            to:      userDoc.email,
            subject: `[Placement Cell] Round 1 Interview — ${job.title} at ${job.company.name}`,
            text:    shortMsg,
            html:    interviewNotificationTemplate({
              studentName: app.student.name || 'Student',
              companyName: job.company.name,
              jobTitle:    job.title,
              roundName:   interviewDetails.roundName,
              roundNumber: 1,
              date:        displayDate,
              time:        displayTime,
              endTime:     displayEnd,
              mode:        interviewDetails.mode,
              meetingPlatform:     interviewDetails.meetingPlatform,
              meetingLink:         interviewDetails.meetingLink,
              meetingInstructions: interviewDetails.meetingInstructions,
              venue:               interviewDetails.venue,
              buildingRoom:        interviewDetails.buildingRoom,
              completeAddress:     interviewDetails.completeAddress,
              reportingTime:       interviewDetails.reportingTime,
              venueInstructions:   interviewDetails.venueInstructions,
              whatWillHappen:      interviewDetails.whatWillHappen,
              description:         interviewDetails.description,
              topics:              interviewDetails.topics,
              additionalInstructions: interviewDetails.additionalInstructions,
              portalUrl,
            }),
          });
        }
      }
    }

    const emailResults = await sendMailBatch(mailMsgs);
    const emailsSent   = emailResults.filter((r) => r.success).length;
    const emailsFailed = emailResults.length - emailsSent;

    return res.json({
      message: `${result.modifiedCount} student(s) assigned to Round 1 & interview scheduled. Emails: ${emailsSent} sent, ${emailsFailed} failed.`,
      updated: result.modifiedCount,
      emailsSent,
      emailsFailed,
    });
  }

  for (const app of eligible) {
    if (app.student?.user) {
      await notify(app.student.user, 'Assigned to Round 1',
        `You have been assigned to Round 1 for ${job.title} at ${job.company.name}.`);
    }
  }

  res.json({ message: `${result.modifiedCount} student(s) assigned to Round 1.`, updated: result.modifiedCount });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/preview-shortlist
// Multipart: file + { jobId, currentRound }
// ─────────────────────────────────────────────────────────────────
router.post('/preview-shortlist', uploadExcel.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Please upload a file' });

  const { jobId, currentRound } = req.body;
  const cleanup = () => { try { fs.unlinkSync(req.file.path); } catch (_) {} };

  if (!jobId || currentRound === undefined) { cleanup(); return res.status(400).json({ message: 'jobId and currentRound are required' }); }

  const round = parseInt(currentRound, 10);
  if (isNaN(round) || round < 1) { cleanup(); return res.status(400).json({ message: 'currentRound must be ≥ 1' }); }

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job)               { cleanup(); return res.status(404).json({ message: 'Job not found' }); }
  if (job.resultDeclared) { cleanup(); return res.status(400).json({ message: 'Results declared. Job is locked.' }); }

  let rawRolls;
  try { rawRolls = parseRollNumbers(req.file.path); }
  catch (e) { cleanup(); return res.status(400).json({ message: `Parse error: ${e.message}` }); }
  finally   { cleanup(); }

  const seen = new Set(); const duplicates = []; const unique = [];
  rawRolls.forEach((r) => { if (seen.has(r)) duplicates.push(r); else { seen.add(r); unique.push(r); } });

  const students     = await Student.find({ rollNumber: { $in: unique } }).select('_id name rollNumber user');
  const foundSet     = new Set(students.map((s) => s.rollNumber));
  const notFound     = unique.filter((r) => !foundSet.has(r));
  const studentIds   = students.map((s) => s._id);
  const applications = await Application.find({ job: jobId, student: { $in: studentIds } })
    .populate('student', 'name rollNumber');

  const appBySid = {};
  applications.forEach((a) => { appBySid[String(a.student._id)] = a; });

  const didNotApply      = students.filter((s) => !appBySid[String(s._id)]).map((s) => ({ rollNumber: s.rollNumber, name: s.name }));
  const eligibleApps     = [];
  const wrongRound       = [];
  const alreadyProcessed = [];

  applications.forEach((app) => {
    const rn = app.student.rollNumber;
    if (app.currentRound === round && !TERMINAL.includes(app.status)) {
      eligibleApps.push({ applicationId: app._id, studentId: app.student._id, rollNumber: rn, name: app.student.name, currentRound: app.currentRound, status: app.status });
    } else if (app.currentRound > round || TERMINAL.includes(app.status)) {
      alreadyProcessed.push({ rollNumber: rn, name: app.student.name, currentRound: app.currentRound, status: app.status });
    } else {
      wrongRound.push({ rollNumber: rn, name: app.student.name, currentRound: app.currentRound });
    }
  });

  // Query ALL students currently in this round who are NOT among the eligible apps → will be auto-rejected
  const eligibleAppIds = eligibleApps.map((e) => e.applicationId);
  const rejectApps = await Application.find({
    job: jobId, currentRound: round, status: { $nin: TERMINAL }, _id: { $nin: eligibleAppIds },
  }).populate('student', 'name rollNumber');

  const willBeRejected = rejectApps.map((a) => ({
    rollNumber: a.student?.rollNumber, name: a.student?.name, currentRound: a.currentRound, applicationId: a._id,
  }));

  res.json({
    summary: {
      totalInFile: rawRolls.length, uniqueInFile: unique.length, duplicates: duplicates.length,
      matched: students.length, notFound: notFound.length, didNotApply: didNotApply.length,
      wrongRound: wrongRound.length, alreadyProcessed: alreadyProcessed.length,
      eligibleToAdvance: eligibleApps.length, willBeRejected: willBeRejected.length,
    },
    details: { duplicates, notFound, didNotApply, wrongRound, alreadyProcessed, eligible: eligibleApps, willBeRejected },
    meta: { jobId, jobTitle: job.title, company: job.company?.name, currentRound: round, nextRound: round + 1 },
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/confirm-shortlist
// Body: { jobId, currentRound, applicationIds, autoRejectOthers? }
// ─────────────────────────────────────────────────────────────────
router.post('/confirm-shortlist', asyncHandler(async (req, res) => {
  const { jobId, currentRound, applicationIds, autoRejectOthers = true } = req.body;
  if (!jobId || currentRound === undefined || !Array.isArray(applicationIds) || !applicationIds.length) {
    return res.status(400).json({ message: 'jobId, currentRound and applicationIds[] are required' });
  }
  const round = parseInt(currentRound, 10);
  if (isNaN(round) || round < 1) {
    return res.status(400).json({ message: 'currentRound must be ≥ 1' });
  }
  const job   = await Job.findById(jobId).populate('company', 'name');
  if (!job)               return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Results declared. Job is locked.' });

  const nextRound = round + 1;

  const toAdvance = await Application.find({
    _id: { $in: applicationIds }, job: jobId, currentRound: round, status: { $nin: TERMINAL },
  }).populate('student', 'user name rollNumber');

  if (!toAdvance.length) return res.status(400).json({ message: 'No valid applications to advance.' });

  const advanceOps = toAdvance.map((app) => ({
    updateOne: {
      filter: { _id: app._id },
      update: {
        $set: { currentRound: nextRound, status: 'Shortlisted' },
        $push: {
          history:      { status: 'Shortlisted', at: new Date() },
          roundHistory: { round: nextRound, assignedAt: new Date(), note: `Advanced R${round}→R${nextRound} via Excel` },
        },
      },
    },
  }));
  await Application.bulkWrite(advanceOps, { ordered: false });

  // Auto-reject remaining Round-N students not in the uploaded list
  let rejectedCount = 0;
  let rejectEmailsSent = 0;
  let rejectEmailsFailed = 0;
  if (autoRejectOthers) {
    const toReject = await Application.find({
      job: jobId, currentRound: round, status: { $nin: TERMINAL },
      _id: { $nin: applicationIds },
    }).populate('student', 'user name rollNumber');

    if (toReject.length) {
      const rejectOps = toReject.map((app) => ({
        updateOne: {
          filter: { _id: app._id },
          update: {
            $set: { status: 'Rejected', rejectionReason: `Not shortlisted after Round ${round}`, rejectionEmailSent: false },
            $push: { history: { status: 'Rejected', at: new Date() } },
          },
        },
      }));
      await Application.bulkWrite(rejectOps, { ordered: false });
      await Interview.updateMany(
        { application: { $in: toReject.map((a) => a._id) }, status: 'Scheduled' },
        { $set: { status: 'Cancelled', cancelledAt: new Date(), cancellationReason: `Not shortlisted after Round ${round}` } }
      );
      rejectedCount = toReject.length;

      const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
      const rejectMsgs = [];
      const emailToAppId = {};
      for (const app of toReject) {
        const userDoc = await User.findById(app.student?.user).select('email');
        await notify(app.student?.user, `Not shortlisted for Round ${nextRound}`,
          `You were not shortlisted for Round ${nextRound} of ${job.title} at ${job.company.name}.`, { sendEmail: false });
        if (userDoc?.email) {
          emailToAppId[userDoc.email] = app._id;
          rejectMsgs.push({
            to:      userDoc.email,
            subject: `[Placement Cell] Result — ${job.title} at ${job.company.name}`,
            text:    `Dear ${app.student.name}, you have not been shortlisted for Round ${nextRound} of ${job.title}.`,
            html:    roundRejectionTemplate({ studentName: app.student.name, companyName: job.company.name, jobTitle: job.title, roundNumber: round, portalUrl }),
          });
        }
      }
      const emailResults = await sendMailBatch(rejectMsgs);
      const sentIds = emailResults.filter((r) => r.success).map((r) => emailToAppId[r.to]).filter(Boolean);
      rejectEmailsSent   = sentIds.length;
      rejectEmailsFailed = emailResults.length - sentIds.length;
      if (sentIds.length) {
        await Application.updateMany({ _id: { $in: sentIds } }, { rejectionEmailSent: true });
      }
    }
  }

  for (const app of toAdvance) {
    if (app.student?.user) {
      await notify(app.student.user, `Shortlisted for Round ${nextRound}`,
        `Congratulations! You are shortlisted for Round ${nextRound} of ${job.title} at ${job.company.name}.`, { sendEmail: false });
    }
  }

  res.json({
    message: `${toAdvance.length} student(s) advanced to Round ${nextRound}. ${rejectedCount} rejected (${rejectEmailsSent} rejection emails sent, ${rejectEmailsFailed} failed).`,
    advanced: toAdvance.length, rejected: rejectedCount, nextRound,
    rejectEmailsSent, rejectEmailsFailed,
    advancedApplicationIds: toAdvance.map((a) => String(a._id)),
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/schedule-interviews
// ─────────────────────────────────────────────────────────────────
router.post('/schedule-interviews', asyncHandler(async (req, res) => {
  const {
    jobId, roundNumber, roundName, date, time, endTime, mode,
    meetingPlatform, meetingLink, meetingInstructions,
    venue, buildingRoom, completeAddress, reportingTime, venueInstructions,
    whatWillHappen, description, topics, additionalInstructions,
    applicationIds,
  } = req.body;

  if (!jobId || !roundNumber || !roundName || !date || !time || !mode) {
    return res.status(400).json({ message: 'jobId, roundNumber, roundName, date, time and mode are required' });
  }
  if (!Array.isArray(applicationIds) || !applicationIds.length) {
    return res.status(400).json({ message: 'applicationIds[] must be non-empty' });
  }
  if (mode === 'Online'  && !meetingLink) return res.status(400).json({ message: 'Meeting link required for Online mode' });
  if (mode === 'Offline' && !venue)       return res.status(400).json({ message: 'Venue required for Offline mode' });

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job)               return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Results declared. Job is locked.' });

  const dateError = await validateInterviewDate({
    date,
    job,
    roundNumber,
    applicationIds,
  });
  if (dateError) {
    return res.status(400).json({ message: dateError });
  }

  const apps = await Application.find({
    _id: { $in: applicationIds },
    job: jobId,
    status: { $nin: TERMINAL },
  }).populate({ path: 'student', select: 'user name rollNumber' });

  if (!apps.length) return res.status(400).json({ message: 'No matching applications found' });

  const displayDate = new Date(date).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
  const displayTime = fmt12h(time);
  const displayEnd  = endTime ? fmt12h(endTime) : '';

  const ivDocs = apps.map((app) =>
    buildInterviewPayload(req.body, app._id, app.student._id, job._id, roundNumber)
  );
  try { await Interview.insertMany(ivDocs, { ordered: false }); }
  catch (_) { /* partial insert ok */ }

  await Application.bulkWrite(apps.map((app) => ({
    updateOne: {
      filter: { _id: app._id },
      update: { $set: { status: 'Interview Scheduled' }, $push: { history: { status: 'Interview Scheduled', at: new Date() } } },
    },
  })), { ordered: false });

  const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  const mailMsgs  = [];
  for (const app of apps) {
    const userDoc  = await User.findById(app.student?.user).select('email');
    const shortMsg = `Your interview for ${job.title} at ${job.company.name} is on ${displayDate} at ${displayTime} (${mode}).`;
    await notify(app.student?.user, `Interview Scheduled — ${roundName}`, shortMsg, { sendEmail: false });
    if (userDoc?.email) {
      mailMsgs.push({
        to:      userDoc.email,
        subject: `[Placement Cell] Interview Scheduled — ${job.title}`,
        text:    shortMsg,
        html:    interviewNotificationTemplate({
          studentName: app.student.name || 'Student', companyName: job.company.name,
          jobTitle: job.title, roundName, roundNumber: Number(roundNumber),
          date: displayDate, time: displayTime, endTime: displayEnd, mode,
          meetingPlatform, meetingLink: meetingLink || '', meetingInstructions,
          venue: venue || '', buildingRoom, completeAddress, reportingTime, venueInstructions,
          whatWillHappen, description, topics, additionalInstructions, portalUrl,
        }),
      });
    }
  }
  const emailResults = await sendMailBatch(mailMsgs);
  const emailsFailed = emailResults.filter((r) => !r.success).length;

  res.status(201).json({
    message: `Interview scheduled for ${apps.length} student(s). Emails: ${mailMsgs.length - emailsFailed} sent, ${emailsFailed} failed.`,
    scheduled: apps.length, roundName, date: displayDate, time: displayTime, mode,
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/preview-company-select
// Multipart: file + { jobId }
// ─────────────────────────────────────────────────────────────────
router.post('/preview-company-select', uploadExcel.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Please upload a file' });
  const { jobId } = req.body;
  const cleanup = () => { try { fs.unlinkSync(req.file.path); } catch (_) {} };

  if (!jobId) { cleanup(); return res.status(400).json({ message: 'jobId is required' }); }

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job)               { cleanup(); return res.status(404).json({ message: 'Job not found' }); }
  if (job.resultDeclared) { cleanup(); return res.status(400).json({ message: 'Results already declared for this job.' }); }

  let rawRolls;
  try { rawRolls = parseRollNumbers(req.file.path); }
  catch (e) { cleanup(); return res.status(400).json({ message: `Parse error: ${e.message}` }); }
  finally   { cleanup(); }

  const seen = new Set(); const duplicates = []; const unique = [];
  rawRolls.forEach((r) => { if (seen.has(r)) duplicates.push(r); else { seen.add(r); unique.push(r); } });

  const students   = await Student.find({ rollNumber: { $in: unique } }).select('_id name rollNumber');
  const foundSet   = new Set(students.map((s) => s.rollNumber));
  const notFound   = unique.filter((r) => !foundSet.has(r));
  const studentIds = students.map((s) => s._id);

  const applications = await Application.find({ job: jobId, student: { $in: studentIds } })
    .populate('student', 'name rollNumber');

  const appBySid = {};
  applications.forEach((a) => { appBySid[String(a.student._id)] = a; });

  const didNotApply      = students.filter((s) => !appBySid[String(s._id)]).map((s) => ({ rollNumber: s.rollNumber, name: s.name }));
  const alreadySelected  = applications.filter((a) => a.status === 'Selected').map((a) => ({ rollNumber: a.student.rollNumber, name: a.student.name }));
  const eligibleToSelect = applications
    .filter((a) => a.status !== 'Selected' && a.status !== 'Withdrawn' && a.status !== 'Rejected')
    .map((a) => ({ applicationId: a._id, studentId: a.student._id, rollNumber: a.student.rollNumber, name: a.student.name }));

  const selectedIds = eligibleToSelect.map((e) => e.applicationId);
  const rejectApps  = await Application.find({
    job: jobId, status: { $nin: ['Selected', 'Withdrawn', 'Rejected'] }, _id: { $nin: selectedIds },
  }).populate('student', 'name rollNumber');

  const willBeRejected = rejectApps.map((a) => ({
    applicationId: a._id, rollNumber: a.student?.rollNumber, name: a.student?.name, status: a.status,
  }));

  res.json({
    summary: {
      totalInFile: rawRolls.length, uniqueInFile: unique.length, duplicates: duplicates.length,
      matched: students.length, notFound: notFound.length, didNotApply: didNotApply.length,
      alreadySelected: alreadySelected.length, eligibleToSelect: eligibleToSelect.length,
      willBeRejected: willBeRejected.length,
    },
    details: { duplicates, notFound, didNotApply, alreadySelected, eligible: eligibleToSelect, willBeRejected },
    meta: { jobId, jobTitle: job.title, company: job.company?.name },
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/confirm-company-select
// Body: { jobId, applicationIds[], instructions?, package? }
// ─────────────────────────────────────────────────────────────────
router.post('/confirm-company-select', asyncHandler(async (req, res) => {
  const { jobId, applicationIds, instructions } = req.body;
  if (!jobId || !Array.isArray(applicationIds) || !applicationIds.length) {
    return res.status(400).json({ message: 'jobId and applicationIds[] are required' });
  }

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job)               return res.status(404).json({ message: 'Job not found' });
  if (job.resultDeclared) return res.status(400).json({ message: 'Results already declared for this job.' });

  const selectedApps = await Application.find({
    _id: { $in: applicationIds }, job: jobId, status: { $nin: ['Selected', 'Withdrawn', 'Rejected'] },
  }).populate({ path: 'student', select: 'user name rollNumber' });

  if (!selectedApps.length) return res.status(400).json({ message: 'No valid applications to confirm.' });

  const rejectedApps = await Application.find({
    job: jobId, status: { $nin: ['Selected', 'Withdrawn', 'Rejected'] }, _id: { $nin: selectedApps.map((a) => a._id) },
  }).populate({ path: 'student', select: 'user name rollNumber' });

  const rawPkg = req.body.package;
  const pkg = rawPkg !== undefined && rawPkg !== '' ? Number(rawPkg) : job.package;
  if (rawPkg !== undefined && rawPkg !== '' && (Number.isNaN(pkg) || pkg < 0)) {
    return res.status(400).json({ message: 'Invalid package value' });
  }
  const now = new Date();

  await withOptionalTransaction(async (session) => {
    const opts = session ? { session } : {};

    // 1. Mark selected applications
    await Application.bulkWrite(selectedApps.map((app) => ({
      updateOne: {
        filter: { _id: app._id },
        update: { $set: { status: 'Selected' }, $push: { history: { status: 'Selected', at: now } } },
      },
    })), { ordered: false, ...opts });

    // 2. Update Student placement status
    await Student.bulkWrite(selectedApps.map((app) => ({
      updateOne: {
        filter: { _id: app.student._id },
        update: {
          $set: {
            placementStatus: 'Placed',
            placedCompany: job.company.name,
            ...(pkg !== undefined && pkg !== null ? { placedPackage: pkg } : {}),
          },
        },
      },
    })), { ordered: false, ...opts });

    // 3. Upsert Result records for Selected students (prevents duplicates)
    await Result.bulkWrite(selectedApps.map((app) => ({
      updateOne: {
        filter: { application: app._id },
        update: {
          $set: {
            application: app._id, student: app.student._id, job: job._id,
            status: 'Selected', package: pkg, remarks: instructions || 'Selected in final placement results',
            declaredBy: req.user._id,
          },
        },
        upsert: true,
      },
    })), { ordered: false, ...opts });

    // 4. Mark remaining eligible applications as Rejected + upsert Result records
    if (rejectedApps.length) {
      await Application.bulkWrite(rejectedApps.map((app) => ({
        updateOne: {
          filter: { _id: app._id },
          update: {
            $set: { status: 'Rejected', rejectionReason: 'Not selected in final placement results', rejectionEmailSent: false },
            $push: { history: { status: 'Rejected', at: now } },
          },
        },
      })), { ordered: false, ...opts });

      await Result.bulkWrite(rejectedApps.map((app) => ({
        updateOne: {
          filter: { application: app._id },
          update: {
            $set: {
              application: app._id, student: app.student._id, job: job._id,
              status: 'Rejected', remarks: 'Not selected in final placement results',
              declaredBy: req.user._id,
            },
            $unset: { package: 1 },
          },
          upsert: true,
        },
      })), { ordered: false, ...opts });
    }

    // 5. Lock the job
    await Job.findByIdAndUpdate(jobId, {
      resultDeclared: true, resultDeclaredAt: now, resultDeclaredBy: req.user._id, status: 'Closed',
    }, opts);
  });

  // 6. Send emails + in-app notifications & track successes/failures
  const portalUrl = process.env.CLIENT_URL || 'http://localhost:5173';
  const mailMsgs  = [];
  const metaByEmail = {};

  for (const app of selectedApps) {
    await notify(app.student?.user, '🎉 Selected by Company!',
      `Congratulations! You have been selected by ${job.company.name} for ${job.title}.`, { sendEmail: false });
    const userDoc = await User.findById(app.student?.user).select('email');
    if (userDoc?.email) {
      metaByEmail[userDoc.email] = { applicationId: app._id, name: app.student.name, rollNumber: app.student.rollNumber, type: 'Selected' };
      mailMsgs.push({
        to:      userDoc.email,
        subject: `[Placement Cell] 🎉 You are Selected — ${job.title} at ${job.company.name}`,
        text:    `Congratulations ${app.student.name}! You have been selected by ${job.company.name} for ${job.title}.`,
        html:    companySelectionTemplate({
          studentName: app.student.name || 'Student', companyName: job.company.name,
          jobTitle: job.title, instructions, portalUrl,
        }),
      });
    }
  }

  for (const app of rejectedApps) {
    await notify(app.student?.user, `Final Result — ${job.title}`,
      `Thank you for participating in ${job.company.name} (${job.title}). Unfortunately, you were not selected in the final results.`, { sendEmail: false });
    const userDoc = await User.findById(app.student?.user).select('email');
    if (userDoc?.email) {
      metaByEmail[userDoc.email] = { applicationId: app._id, name: app.student.name, rollNumber: app.student.rollNumber, type: 'Rejected' };
      mailMsgs.push({
        to:      userDoc.email,
        subject: `[Placement Cell] Final Result — ${job.title} at ${job.company.name}`,
        text:    `Dear ${app.student.name}, thank you for participating in ${job.company.name} for ${job.title}. Unfortunately, you were not selected.`,
        html:    finalResultTemplate({
          studentName: app.student.name || 'Student', companyName: job.company.name,
          jobTitle: job.title, status: 'Rejected', remarks: 'Not selected in final placement results', portalUrl,
        }),
      });
    }
  }

  const emailResults = await sendMailBatch(mailMsgs);
  const failedEmails = [];
  const sentRejectedIds = [];

  emailResults.forEach((r) => {
    const m = metaByEmail[r.to];
    if (r.success) {
      if (m?.type === 'Rejected') sentRejectedIds.push(m.applicationId);
    } else {
      failedEmails.push({ ...m, email: r.to, error: r.error || 'Failed to send' });
    }
  });

  if (sentRejectedIds.length) {
    await Application.updateMany({ _id: { $in: sentRejectedIds } }, { rejectionEmailSent: true });
  }

  res.json({
    message: `Final results declared! ${selectedApps.length} Selected, ${rejectedApps.length} Rejected. Job locked. Emails: ${emailResults.length - failedEmails.length} sent, ${failedEmails.length} failed.`,
    selected: selectedApps.length,
    rejected: rejectedApps.length,
    emailsSent: emailResults.length - failedEmails.length,
    emailsFailed: failedEmails.length,
    failedEmails,
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/retry-result-emails
// Body: { jobId, failedEmails: [{ applicationId, type }], instructions? }
// ─────────────────────────────────────────────────────────────────
router.post('/retry-result-emails', asyncHandler(async (req, res) => {
  const { jobId, failedEmails, instructions } = req.body;
  if (!jobId || !Array.isArray(failedEmails) || !failedEmails.length) {
    return res.status(400).json({ message: 'jobId and failedEmails[] are required' });
  }

  const job = await Job.findById(jobId).populate('company', 'name');
  if (!job) return res.status(404).json({ message: 'Job not found' });

  const appIds = failedEmails.map((f) => f.applicationId);
  const apps   = await Application.find({ _id: { $in: appIds }, job: jobId }).populate('student', 'user name rollNumber');

  const portalUrl   = process.env.CLIENT_URL || 'http://localhost:5173';
  const mailMsgs    = [];
  const metaByEmail = {};

  for (const app of apps) {
    const userDoc = await User.findById(app.student?.user).select('email');
    if (!userDoc?.email) continue;
    const isSel = app.status === 'Selected';
    metaByEmail[userDoc.email] = { applicationId: app._id, name: app.student.name, rollNumber: app.student.rollNumber, type: app.status };
    mailMsgs.push({
      to:      userDoc.email,
      subject: isSel
        ? `[Placement Cell] 🎉 You are Selected — ${job.title} at ${job.company.name}`
        : `[Placement Cell] Final Result — ${job.title} at ${job.company.name}`,
      text: isSel
        ? `Congratulations ${app.student.name}! You have been selected by ${job.company.name} for ${job.title}.`
        : `Dear ${app.student.name}, unfortunately you were not selected for ${job.title} at ${job.company.name}.`,
      html: isSel
        ? companySelectionTemplate({ studentName: app.student.name || 'Student', companyName: job.company.name, jobTitle: job.title, instructions, portalUrl })
        : finalResultTemplate({ studentName: app.student.name || 'Student', companyName: job.company.name, jobTitle: job.title, status: 'Rejected', remarks: app.rejectionReason, portalUrl }),
    });
  }

  const emailResults = await sendMailBatch(mailMsgs);
  const stillFailed  = [];
  const sentRejectedIds = [];

  emailResults.forEach((r) => {
    const m = metaByEmail[r.to];
    if (r.success) {
      if (m?.type === 'Rejected') sentRejectedIds.push(m.applicationId);
    } else {
      stillFailed.push({ ...m, email: r.to, error: r.error || 'Failed to send' });
    }
  });

  if (sentRejectedIds.length) {
    await Application.updateMany({ _id: { $in: sentRejectedIds } }, { rejectionEmailSent: true });
  }

  res.json({
    message: `Retry complete: ${emailResults.length - stillFailed.length} sent, ${stillFailed.length} still failed.`,
    emailsSent: emailResults.length - stillFailed.length,
    emailsFailed: stillFailed.length,
    failedEmails: stillFailed,
  });
}));

// ─────────────────────────────────────────────────────────────────
// POST /api/bulk/reopen-results
// Body: { jobId, reason }
// ─────────────────────────────────────────────────────────────────
router.post('/reopen-results', asyncHandler(async (req, res) => {
  const { jobId, reason } = req.body;
  if (!jobId || !reason?.trim()) {
    return res.status(400).json({ message: 'jobId and reason are required to reopen results' });
  }

  const job = await Job.findById(jobId);
  if (!job) return res.status(404).json({ message: 'Job not found' });
  if (!job.resultDeclared) return res.status(400).json({ message: 'Job results are not locked.' });

  job.resultDeclared = false;
  job.status = new Date(job.deadline) < new Date() ? 'Expired' : 'Open';
  job.reopenHistory.push({
    reopenedAt: new Date(),
    reopenedBy: req.user._id,
    reason: reason.trim(),
  });
  await job.save();

  res.json({ message: 'Result workflow reopened and logged in audit history.', job });
}));

// ─────────────────────────────────────────────────────────────────
// GET /api/bulk/template/:type  — Download Excel template
// type: 'shortlist' or 'selection'
// ─────────────────────────────────────────────────────────────────
router.get('/template/:type', asyncHandler(async (req, res) => {
  const { type } = req.params;
  if (!['shortlist', 'selection'].includes(type)) {
    return res.status(400).json({ message: 'Invalid template type. Must be "shortlist" or "selection".' });
  }
  const label = type === 'selection' ? 'Company_Final_Selection' : 'Round_Shortlist';
  const wb    = XLSX.utils.book_new();
  const ws    = XLSX.utils.aoa_to_sheet([
    ['Roll Number'],
    ['13071025119'],
    ['13071025120'],
  ]);
  ws['!cols'] = [{ wch: 20 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Roll Numbers');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename="${label}_Template.xlsx"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
}));

module.exports = router;
