// backend/notification.js
const { Resend } = require('resend');

const resend = new Resend(process.env.RESEND_API_KEY);

const sendLeaveNotificationEmail = async ({
  eventType, // 'LEAVE_REQUESTED' | 'LEAVE_APPROVED'
  employee,
  leaveType,
  requestedDays,
  startDate,
  endDate,
  currentRemaining,
  exceedsQuota,
  exceededBy,
  reason,
  attachmentName,
  attachmentData,
  approvedBy,
  recipients // Optional array of HR email addresses queried from PostgreSQL
}) => {
  if (!process.env.RESEND_API_KEY) {
    console.warn('⚠️ RESEND_API_KEY not configured. Skipping email dispatch.');
    return { success: false, reason: 'API key missing' };
  }

  const normalizedRecipients = Array.isArray(recipients)
    ? [...new Set(recipients.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean))]
    : [];

  const fallbackEmail = process.env.HR_NOTIFICATION_EMAIL
    ? String(process.env.HR_NOTIFICATION_EMAIL).trim()
    : '';

  const toList = normalizedRecipients.length > 0
    ? normalizedRecipients
    : fallbackEmail
      ? [fallbackEmail]
      : [];

  if (toList.length === 0) {
    console.error('❌ No HR recipient emails found in database and HR_NOTIFICATION_EMAIL is not set.');
    return { success: false, reason: 'Recipient email missing' };
  }

  const isBreach = exceedsQuota && exceededBy > 0;
  const subjectPrefix = isBreach ? '🚨 URGENT QUOTA EXCEEDED:' : '📋 Leave Notification:';
  const actionLabel = eventType === 'LEAVE_APPROVED' ? `Approved by ${approvedBy}` : 'New Leave Requested';
  const dateRangeText = startDate
    ? (endDate && endDate !== startDate ? `${startDate} to ${endDate}` : startDate)
    : 'Not specified';
  const shortRemaining = Math.max(0, Math.round((2 - (employee.shortLeavesTaken ?? 0)) * 10) / 10);

  // Extract Base64 file content for Resend attachment if provided
  const attachments = [];
  if (attachmentName && attachmentData && attachmentData.includes(';base64,')) {
    const base64Content = attachmentData.split(';base64,')[1];
    if (base64Content) {
      attachments.push({
        filename: attachmentName,
        content: base64Content
      });
    }
  }

  try {
    const emailPayload = {
      from: 'Leave Management System <onboarding@resend.dev>',
      to: toList,
      subject: `${subjectPrefix} ${employee.name} (${employee.dept}) - ${actionLabel}`,
      html: `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 600px; border: 1px solid ${isBreach ? '#dc2626' : '#cbd5e1'}; border-radius: 8px;">
          <h2 style="color: ${isBreach ? '#dc2626' : '#1178a4'}; margin-top: 0;">
            ${isBreach ? '🚨 Leave Quota Exceeded Alert' : '📋 Leave Taken / Action Notification for HR'}
          </h2>
          <p>
            <strong>Status:</strong> ${actionLabel}<br/>
            Please review and manually deduct the approved leave count in the Staff Records table.
          </p>
          <table style="width: 100%; border-collapse: collapse; margin-top: 15px;">
            <tr><td style="padding: 8px; font-weight: bold; width: 170px;">Employee:</td><td>${employee.name} (${employee.id})</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Department & Role:</td><td>${employee.dept} (${employee.role})</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Leave Category:</td><td>${leaveType}</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Leave Dates:</td><td>${dateRangeText}</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Days / Count Requested:</td><td>${requestedDays}</td></tr>
            ${eventType === 'LEAVE_APPROVED' ? `<tr><td style="padding: 8px; font-weight: bold;">Approved By:</td><td><strong>${approvedBy}</strong></td></tr>` : ''}
            <tr><td style="padding: 8px; font-weight: bold;">Current Remaining (${leaveType}):</td><td>${currentRemaining}</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">All Leave Balances:</td><td>Annual: ${employee.remainingAnnual ?? 'N/A'} | Casual: ${employee.remainingCasual ?? 'N/A'} | Short: ${shortRemaining} / 2</td></tr>
            ${isBreach ? `<tr><td style="padding: 8px; font-weight: bold; color: #dc2626;">Exceeded Quota By:</td><td style="color: #dc2626; font-weight: bold;">${exceededBy}</td></tr>` : ''}
            <tr><td style="padding: 8px; font-weight: bold;">Reason:</td><td>${reason || 'None provided'}</td></tr>
            <tr><td style="padding: 8px; font-weight: bold;">Supporting Evidence:</td><td>${attachmentName ? `📎 ${attachmentName} (Attached)` : 'None attached'}</td></tr>
          </table>
        </div>
      `
    };

    if (attachments.length > 0) {
      emailPayload.attachments = attachments;
    }

    const { data, error } = await resend.emails.send(emailPayload);

    if (error) {
      console.error('❌ Resend API Error:', error.message);
      return { success: false, error: error.message };
    }

    console.log(`✅ HR Notification email dispatched to ${toList.join(', ')}! ID:`, data.id);
    return { success: true, id: data.id };
  } catch (err) {
    console.error('❌ Unexpected email error:', err.message);
    return { success: false, error: err.message };
  }
};

module.exports = { sendLeaveNotificationEmail };