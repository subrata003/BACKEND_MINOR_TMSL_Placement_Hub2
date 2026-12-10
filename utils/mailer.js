const nodemailer = require('nodemailer');

let transporter;

// ─── Email Configuration ──────────────────────────────────────────

const enabled = () =>
  process.env.EMAIL_ENABLED === 'true' &&
  !!process.env.SMTP_USER &&
  !!process.env.SMTP_PASS;

// ─── Nodemailer Transporter ───────────────────────────────────────

const getTransport = () => {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return transporter;
};

// Verify SMTP connection only when email is enabled
if (enabled()) {
  getTransport()
    .verify()
    .then(() => console.log('SMTP connection successful!'))
    .catch((err) => console.error('SMTP connection failed:', err.message));
}

// ─── HTML Helpers ─────────────────────────────────────────────────

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

exports.esc = esc;

const layout = (body) => `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;background:#fff">
  <div style="background:#4f46e5;color:#fff;padding:18px 24px">
    <div style="font-size:20px;font-weight:bold">🎓 Campus Placement Portal</div>
    <div style="font-size:13px;opacity:.85;margin-top:2px">Techno Main Salt Lake — Placement Cell</div>
  </div>
  <div style="padding:24px;color:#1f2937;line-height:1.65">
    ${body}
  </div>
  <div style="background:#f9fafb;color:#6b7280;padding:12px 24px;font-size:12px;border-top:1px solid #e5e7eb">
    Automated message from Placement Cell, TMSL. Do not reply.<br>
    For queries, contact your Placement Coordinator.
  </div>
</div>`;

const infoRow = (label, value) => `
  <tr>
    <td style="padding:7px 12px;color:#6b7280;font-size:.88rem;width:40%">
      ${esc(label)}
    </td>
    <td style="padding:7px 12px;font-weight:600;font-size:.88rem">
      ${esc(String(value ?? '—'))}
    </td>
  </tr>`;

const infoTable = (rows) => `
  <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;margin:16px 0">
    <tbody>
      ${rows.map(([label, value]) => infoRow(label, value)).join('')}
    </tbody>
  </table>`;

const btn = (text, url) => `
  <a href="${esc(url || process.env.CLIENT_URL || 'http://localhost:5173')}"
     style="display:inline-block;margin-top:8px;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-weight:600">
    ${esc(text)}
  </a>`;

// ─── 1. Generic Email Template ─────────────────────────────────────

exports.template = (title, message) =>
  layout(`
    <h2 style="margin:0 0 12px">${esc(title)}</h2>
    <div style="line-height:1.6">${esc(message).replace(/\n/g, '<br>')}</div>
    ${btn('Open Portal', process.env.CLIENT_URL)}
  `);

// ─── 2. Job Announcement Template ─────────────────────────────────

exports.jobAnnouncementTemplate = ({
  studentName,
  companyName,
  jobTitle,
  jobType,
  location,
  packageLPA,
  deadline,
  portalUrl,
}) =>
  layout(`
    <p>Dear <strong>${esc(studentName)}</strong>,</p>
    <p>
      A new placement drive is open and
      <strong style="color:#16a34a">you are eligible to apply!</strong>
    </p>
    <h3 style="color:#4f46e5">
      🏢 ${esc(companyName)} — ${esc(jobTitle)}
    </h3>
    ${infoTable([
      ['Job Type', jobType],
      ['Location', location],
      ['Package', packageLPA],
      ['Apply Before', deadline],
    ])}
    <p style="color:#4b5563;font-size:.9rem">
      ⏰ Apply before the deadline through the portal.
    </p>
    ${btn('Apply Now', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);

// ─── 3. Interview Notification Template ────────────────────────────

exports.interviewNotificationTemplate = ({
  studentName,
  companyName,
  jobTitle,
  roundName,
  roundNumber,
  date,
  time,
  endTime,
  mode,
  meetingPlatform,
  meetingLink,
  meetingInstructions,
  venue,
  buildingRoom,
  completeAddress,
  reportingTime,
  venueInstructions,
  whatWillHappen,
  description,
  topics,
  additionalInstructions,
  portalUrl,
}) => {
  const isOnline = String(mode).toLowerCase() === 'online';
  const timeDisplay = endTime ? `${time} – ${endTime}` : time;

  const modeRows = isOnline
    ? `
      ${meetingPlatform ? infoRow('Platform', meetingPlatform) : ''}
      <tr>
        <td style="padding:7px 12px;color:#6b7280;font-size:.88rem;width:40%">
          Meeting Link
        </td>
        <td style="padding:7px 12px;font-weight:600;font-size:.88rem">
          <a href="${esc(meetingLink)}" style="color:#4f46e5">
            ${esc(meetingLink)}
          </a>
        </td>
      </tr>
      ${meetingInstructions ? infoRow('Meeting Instructions', meetingInstructions) : ''}`
    : `
      ${infoRow('Venue', venue)}
      ${buildingRoom ? infoRow('Building / Room', buildingRoom) : ''}
      ${completeAddress ? infoRow('Address', completeAddress) : ''}
      ${reportingTime ? infoRow('Reporting Time', reportingTime) : ''}
      ${venueInstructions ? infoRow('Venue Instructions', venueInstructions) : ''}`;

  const tips = isOnline
    ? `
      <li>Join the meeting <strong>10 minutes before</strong> scheduled time.</li>
      <li>Stable internet connection and working camera/microphone required.</li>
      <li>Keep your <strong>resume ready</strong>.</li>`
    : `
      <li>Arrive at venue <strong>15 minutes before</strong> scheduled time${reportingTime ? ` (Reporting: ${esc(reportingTime)})` : ''}.</li>
      <li>Bring <strong>updated resume</strong> and <strong>college ID card</strong>.</li>
      <li>Dress in <strong>formal attire</strong>.</li>`;

  const detailBlocks = [
    whatWillHappen && `
      <h3 style="color:#4f46e5;margin:16px 0 6px">💡 What Will Happen in This Round</h3>
      <p style="color:#374151;font-size:.9rem;margin:0 0 10px">${esc(whatWillHappen)}</p>`,
    description && `
      <h3 style="color:#4f46e5;margin:12px 0 6px">📄 Description</h3>
      <p style="color:#374151;font-size:.9rem;margin:0 0 10px">${esc(description)}</p>`,
    topics && `
      <h3 style="color:#4f46e5;margin:12px 0 6px">🎯 Topics / Skills Evaluated</h3>
      <p style="color:#374151;font-size:.9rem;margin:0 0 10px">${esc(topics)}</p>`,
    additionalInstructions && `
      <h3 style="color:#4f46e5;margin:12px 0 6px">📝 Additional Instructions</h3>
      <p style="color:#374151;font-size:.9rem;margin:0 0 10px">${esc(additionalInstructions)}</p>`,
  ]
    .filter(Boolean)
    .join('');

  return layout(`
    <p>Dear <strong>${esc(studentName)}</strong>,</p>
    <p>
      🎉 You have been
      <strong style="color:#16a34a">shortlisted</strong>
      for <strong>${esc(roundName)}</strong>
      for <strong>${esc(jobTitle)}</strong>
      at <strong>${esc(companyName)}</strong>.
    </p>
    <h3 style="color:#4f46e5;margin:16px 0 8px">📋 Interview Details</h3>
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;margin:0 0 16px">
      <tbody>
        ${infoRow('Job Role', jobTitle)}
        ${infoRow('Interview Round', `${roundName} (Round ${roundNumber})`)}
        ${infoRow('Date', date)}
        ${infoRow('Time', timeDisplay)}
        ${infoRow('Mode', mode)}
        ${modeRows}
      </tbody>
    </table>
    ${detailBlocks}
    <h3 style="color:#4f46e5;margin:14px 0 8px">📌 Important Instructions</h3>
    <ul style="margin:0 0 16px;padding-left:20px;color:#374151;font-size:.9rem">
      ${tips}
    </ul>
    ${btn('Open Placement Portal', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);
};

// ─── 4. Interview Cancellation Template ────────────────────────────

exports.interviewCancellationTemplate = ({
  studentName,
  companyName,
  jobTitle,
  roundName,
  date,
  time,
  reason,
  portalUrl,
}) =>
  layout(`
    <p>Dear <strong>${esc(studentName)}</strong>,</p>
    <p>
      We regret to inform you that your scheduled interview has been
      <strong style="color:#dc2626">cancelled</strong>.
    </p>
    ${infoTable([
      ['Job Role', jobTitle],
      ['Company', companyName],
      ['Round', roundName],
      ['Scheduled Date', date],
      ['Scheduled Time', time],
      ['Reason', reason || 'Administrative reasons'],
    ])}
    <p style="color:#374151;font-size:.9rem">
      Your application is still active and will be reviewed further.
      You will be notified of any next steps.
    </p>
    ${btn('Open Placement Portal', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);

// ─── 5. Round Rejection Template ───────────────────────────────────

exports.roundRejectionTemplate = ({
  studentName,
  companyName,
  jobTitle,
  roundNumber,
  portalUrl,
}) =>
  layout(`
    <p>Dear <strong>${esc(studentName)}</strong>,</p>
    <p>
      Thank you for participating in the placement process for
      <strong>${esc(jobTitle)}</strong> at
      <strong>${esc(companyName)}</strong>.
    </p>
    <p>
      After careful evaluation of Round ${esc(roundNumber)} interviews,
      we regret to inform you that you have
      <strong style="color:#dc2626">not been shortlisted</strong>
      for the next round.
    </p>
    <p style="color:#374151;font-size:.9rem">
      We appreciate your effort and encourage you to apply for future
      opportunities. Best of luck in your placement journey!
    </p>
    ${btn('View Other Opportunities', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);

// ─── 5b. Application Rejection Template ───────────────────────────

exports.applicationRejectionTemplate = ({
  studentName,
  companyName,
  jobTitle,
  reason,
  portalUrl,
}) =>
  layout(`
    <p>Dear <strong>${esc(studentName)}</strong>,</p>
    <p>
      Thank you for applying for <strong>${esc(jobTitle)}</strong> at
      <strong>${esc(companyName)}</strong>.
    </p>
    <p>
      We regret to inform you that your application has been
      <strong style="color:#dc2626">not shortlisted / rejected</strong>
      for this drive.
    </p>
    ${reason ? infoTable([['Reason / Remarks', reason]]) : ''}
    <p style="color:#374151;font-size:.9rem">
      We appreciate your interest and encourage you to apply for upcoming placement drives.
    </p>
    ${btn('View Other Opportunities', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);

// ─── 6. Final Result Template ──────────────────────────────────────

exports.finalResultTemplate = ({
  studentName,
  companyName,
  jobTitle,
  status,
  packageLPA,
  remarks,
  portalUrl,
}) => {
  const isSelected = status === 'Selected';

  const header = isSelected
    ? `
      <p>🎉 Congratulations <strong>${esc(studentName)}</strong>!</p>
      <p>
        You have been
        <strong style="color:#16a34a">SELECTED</strong>
        for <strong>${esc(jobTitle)}</strong>
        at <strong>${esc(companyName)}</strong>.
      </p>`
    : `
      <p>Dear <strong>${esc(studentName)}</strong>,</p>
      <p>
        Thank you for your effort in the placement process.
        After final evaluation, we regret that you were
        <strong style="color:#dc2626">not selected</strong>
        for <strong>${esc(jobTitle)}</strong>
        at <strong>${esc(companyName)}</strong>.
      </p>`;

  const rows = isSelected
    ? [
        ['Company', companyName],
        ['Job Role', jobTitle],
        ['Package', packageLPA || 'As per company norms'],
        ...(remarks ? [['Remarks', remarks]] : []),
      ]
    : [
        ['Company', companyName],
        ['Job Role', jobTitle],
        ...(remarks ? [['Remarks', remarks]] : []),
      ];

  return layout(`
    ${header}
    ${infoTable(rows)}
    ${
      isSelected
        ? `<p style="color:#374151;font-size:.9rem">
             The Placement Cell will share further joining details soon.
             Congratulations again!
           </p>`
        : `<p style="color:#374151;font-size:.9rem">
             We encourage you to apply for future drives. Best wishes!
           </p>`
    }
    ${btn('Open Placement Portal', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);
};

// ─── 7. Company Selection Confirmation Template ────────────────────

exports.companySelectionTemplate = ({
  studentName,
  companyName,
  jobTitle,
  instructions,
  portalUrl,
}) =>
  layout(`
    <p>🎉 Congratulations, <strong>${esc(studentName)}</strong>!</p>
    <p>
      We are delighted to inform you that
      <strong>${esc(companyName)}</strong> has
      <strong style="color:#16a34a">selected you</strong>
      for the position of <strong>${esc(jobTitle)}</strong>.
    </p>
    ${
      instructions
        ? `<h3 style="color:#4f46e5;margin:16px 0 6px">📝 Next Steps / Instructions</h3>
           <p style="color:#374151;font-size:.9rem">${esc(instructions)}</p>`
        : ''
    }
    <p style="color:#374151;font-size:.9rem">
      The Placement Cell will coordinate with you regarding joining
      formalities. Please check your email regularly.
    </p>
    ${btn('Open Placement Portal', portalUrl)}
    <p style="margin:20px 0 0;color:#6b7280;font-size:.85rem">
      Regards,<br>
      <strong>Placement Cell</strong><br>
      Techno Main Salt Lake
    </p>
  `);

// ─── 8. Send Single Email ──────────────────────────────────────────

exports.sendMail = async ({ to, subject, text, html }) => {
  if (!enabled()) {
    console.log('Email disabled – skipping:', to);
    return {
      success: false,
      to,
      error: 'Email service disabled',
    };
  }

  try {
    const info = await getTransport().sendMail({
      from:
        process.env.EMAIL_FROM ||
        `"Placement Cell" <${process.env.SMTP_USER}>`,
      to,
      subject,
      text,
      html,
    });

    return {
      success: true,
      to,
      messageId: info.messageId,
    };
  } catch (error) {
    console.error('Email failed:', to, error.message);
    return {
      success: false,
      to,
      error: error.message,
    };
  }
};

// ─── 9. Send Emails in Batches ─────────────────────────────────────

exports.sendMailBatch = async (
  messages,
  { batchSize = 5, delayMs = 1200 } = {}
) => {
  const results = [];

  if (!Array.isArray(messages) || messages.length === 0) {
    return results;
  }

  for (let i = 0; i < messages.length; i += batchSize) {
    const batch = messages.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map((message) => exports.sendMail(message))
    );
    results.push(...batchResults);

    if (i + batchSize < messages.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  return results;
};

// ─── 10. comapy activity alert eamil ─────────────────────────────────────
exports.companyActivityAlertTemplate = ({
  companyName,
  alertType,
  totalJobs,
  lastJobDate,
  reminderDate
}) => {
  return layout(`
    <h2 style="margin:0 0 16px">
      Company Activity Alert
    </h2>

    <p>
      <strong>${esc(companyName)}</strong>
      has not posted any jobs in the target period.
    </p>

    <p>
      <strong>Comparison Type:</strong>
      ${esc(alertType)}
    </p>

    <p>
      <strong>Previous Jobs:</strong>
      ${esc(totalJobs)}
    </p>

    <p>
      <strong>Last Job Date:</strong>
      ${esc(lastJobDate || 'Not available')}
    </p>

    <p>
      <strong>Reminder Date:</strong>
      ${esc(reminderDate)}
    </p>

    <p>Please contact this company for an update.</p>
  `);
};