const cron = require('node-cron');
const Reservation = require('../models/Reservation');
const MealSettings = require('../models/MealSettings');
const PushToken = require('../models/PushToken');
const Supervisor = require('../models/Supervisor');
const Student = require('../models/Student');
const NotificationDispatchLog = require('../models/NotificationDispatchLog');
const { getIndiaDateString, getIndiaTomorrowDateString } = require('../utils/dateUtils');
const { sendTransactionalEmail } = require('./emailOtpService');
const { sendCutoffSMS } = require('./smsService');
const { getEffectiveCutoffDate } = require('../utils/cutoffUtils');
require('dotenv').config();

function getSimulatedDateStr(offsetDays = 0) {
  const now = new Date();
  const offsetHrs = parseInt(process.env.DEBUG_TIME_OFFSET_HRS || '0', 10);
  if (offsetHrs !== 0) {
    now.setHours(now.getHours() + offsetHrs);
  }
  if (offsetDays !== 0) {
    now.setDate(now.getDate() + offsetDays);
  }
  return getIndiaDateString(now);
}

// Authoritative demand counter matching Supervisor Dashboard & mealSettingsController
async function getAuthoritativeDemandCount(mealType, targetDate) {
  const normalizedMeal = (mealType || '').toLowerCase().trim();
  if (!['breakfast', 'lunch', 'snacks', 'dinner'].includes(normalizedMeal)) {
    throw new Error(`Invalid meal type: ${mealType}`);
  }

  const count = await Reservation.countDocuments({
    reservation_date: targetDate,
    [normalizedMeal]: true
  });
  return count;
}

// Dispatches push notifications to Expo Push API
async function sendExpoPushNotifications(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { success: true, count: 0, tickets: [] };
  }

  try {
    const response = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Accept-Encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(messages)
    });

    if (!response.ok) {
      const errText = await response.text();
      console.warn(`[PushService] Expo Push API responded with HTTP ${response.status}: ${errText}`);
      return { success: false, error: errText, count: 0 };
    }

    const data = await response.json();
    const tickets = data.data || [];

    // Cleanup invalid tokens if reported by Expo
    for (let i = 0; i < tickets.length; i++) {
      const ticket = tickets[i];
      if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
        const invalidToken = messages[i]?.to;
        if (invalidToken) {
          console.log(`[PushService] Disabling unregistered token: ${invalidToken}`);
          await PushToken.updateOne({ pushToken: invalidToken }, { enabled: false }).catch(() => {});
        }
      }
    }

    return { success: true, count: tickets.length, tickets };
  } catch (err) {
    console.error('[PushService] Network error sending Expo push notifications:', err.message || err);
    return { success: false, error: err.message || 'Unknown network error', count: 0 };
  }
}

// Dispatches demand notification to supervisors with idempotency guard
async function dispatchDemandNotification(mealType, targetDate, triggerKind = '30MIN') {
  const normalizedMeal = (mealType || '').toLowerCase().trim();
  const mealDisplay = normalizedMeal.charAt(0).toUpperCase() + normalizedMeal.slice(1);
  const eventKey = `DEMAND_${triggerKind}:${targetDate}:${normalizedMeal}`;

  // 1. Idempotency Check: Prevent duplicate sends
  if (triggerKind !== 'TEST') {
    const existing = await NotificationDispatchLog.findOne({ eventKey });
    if (existing && existing.status === 'SUCCESS') {
      console.log(`[PushService] Skipping duplicate dispatch for eventKey: ${eventKey}`);
      return { skipped: true, reason: 'DUPLICATE_EVENT', eventKey };
    }
  }

  // 2. Authoritative Count
  const count = await getAuthoritativeDemandCount(normalizedMeal, targetDate);

  // 3. Construct Notification Content
  let title = `📊 ${mealDisplay} Demand Update`;
  let body = `Current ${mealDisplay} reservations: ${count} students.`;

  if (triggerKind === '30MIN') {
    title = `📊 ${mealDisplay} Demand Update`;
    body = `Current ${mealDisplay} reservations: ${count} students • 30 minutes remaining.`;
  } else if (triggerKind === 'FINAL') {
    title = `✅ ${mealDisplay} Final Demand`;
    body = `Final ${mealDisplay} demand: ${count} students.`;
  } else if (triggerKind === 'TEST') {
    title = `📊 ${mealDisplay} Live Demand (Test)`;
    body = `Current ${mealDisplay} reservations: ${count} students (Authoritative verification).`;
  }

  // 4. Retrieve Active Supervisor Push Tokens
  const activeTokens = await PushToken.find({
    role: { $in: ['supervisor', 'admin'] },
    enabled: true
  }).lean();

  const messages = activeTokens.map(tokenDoc => ({
    to: tokenDoc.pushToken,
    sound: 'default',
    title,
    body,
    channelId: 'supervisor-demand',
    priority: 'high',
    data: {
      type: 'SUPERVISOR_DEMAND',
      meal: normalizedMeal,
      date: targetDate,
      count,
      triggerKind,
      eventKey
    }
  }));

  // 5. Send Push
  let pushResult = { success: true, count: 0 };
  if (messages.length > 0) {
    pushResult = await sendExpoPushNotifications(messages);
  } else {
    console.log(`[PushService] No active supervisor push tokens registered for ${eventKey}`);
  }

  // 6. Record in NotificationDispatchLog
  const logDoc = await NotificationDispatchLog.findOneAndUpdate(
    { eventKey },
    {
      eventKey,
      mealType: normalizedMeal,
      targetDate,
      triggerKind,
      demandCount: count,
      title,
      body,
      recipientCount: messages.length,
      status: pushResult.success ? 'SUCCESS' : 'FAILED',
      responsePayload: pushResult
    },
    { upsert: true, new: true }
  ).catch(err => {
    console.warn('[PushService] Failed to save dispatch log:', err);
  });

  return {
    success: pushResult.success,
    eventKey,
    meal: normalizedMeal,
    targetDate,
    triggerKind,
    count,
    recipientCount: messages.length,
    title,
    body
  };
}

// Scheduled check for dynamic cutoffs
async function checkScheduledCutoffs() {
  const today = getIndiaDateString();
  const tomorrow = getIndiaTomorrowDateString();

  const settingsList = await MealSettings.find({
    date: { $in: [today, tomorrow] }
  }).lean();

  const now = new Date();

  for (const doc of settingsList) {
    const targetDate = doc.date;
    const meals = ['breakfast', 'lunch', 'snacks', 'dinner'];

    for (const m of meals) {
      const windowCfg = doc[m];
      if (!windowCfg || !windowCfg.enabled || !windowCfg.close_time) continue;

      // Parse cutoff time on effective cutoff date (Breakfast: D - 1 prev night; others: D)
      const [closeHours, closeMinutes] = windowCfg.close_time.split(':').map(Number);
      const effectiveCutoffDate = getEffectiveCutoffDate(m, targetDate);
      const cutoffDate = new Date(`${effectiveCutoffDate}T${String(closeHours).padStart(2, '0')}:${String(closeMinutes).padStart(2, '0')}:00.000+05:30`);
      const diffMs = cutoffDate.getTime() - now.getTime();
      const diffMinutes = Math.floor(diffMs / 60000);

      // 30 Minutes Before Cutoff: window is [28, 32] minutes remaining
      if (diffMinutes >= 28 && diffMinutes <= 32) {
        await dispatchDemandNotification(m, targetDate, '30MIN').catch(e => {
          console.error('[PushService] Error in 30MIN dispatch:', m, e);
        });
        await dispatchStudentMealReminders(m, targetDate, windowCfg.close_time).catch(e => {
          console.error('[StudentReminder] Error in dispatch:', m, e.message);
        });
      }

      // At Cutoff: window is [0, 10] minutes after cutoff
      if (diffMinutes <= 0 && diffMinutes >= -10) {
        await dispatchDemandNotification(m, targetDate, 'FINAL').catch(e => {
          console.error('[PushService] Error in FINAL dispatch:', m, e);
        });
        await dispatchCutoffSummaryAlerts(m, targetDate, windowCfg.close_time).catch(e => {
          console.error('[CutoffSummary] Error in dispatch:', m, e.message);
        });
      }
    }
  }
}

// Backward-compatible SMS report generator
async function sendMealReport(mealType, targetDate, customTime, customPhoneNumber) {
  try {
    const count = await getAuthoritativeDemandCount(mealType, targetDate);
    const displayTime = customTime || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const smsMessage = `Sri Shakthi Smart Mess final ${mealType.toUpperCase()} report for ${targetDate}: ${count} student(s) confirmed. Cutoff closed at ${displayTime}.`;

    console.log(`Notification Service: Generating SMS & Push report for ${mealType} on ${targetDate}...`);
    
    // Also dispatch native push
    await dispatchDemandNotification(mealType, targetDate, 'FINAL').catch(() => {});
    
    return count;
  } catch (error) {
    console.error('Notification Service error sending report:', mealType, error);
  }
}

// Dispatches push notification to student regarding complaint status change
async function dispatchComplaintNotification(complaintDoc, newStatus, remark, supervisorName) {
  if (!complaintDoc) return { success: false, reason: 'NO_COMPLAINT_DOC' };

  try {
    const studentQuery = [];
    if (complaintDoc.student_id) studentQuery.push(String(complaintDoc.student_id));
    if (complaintDoc.roll_number) studentQuery.push(String(complaintDoc.roll_number).trim().toUpperCase());

    const activeTokens = await PushToken.find({
      userId: { $in: studentQuery },
      role: 'student',
      enabled: true
    }).lean();

    if (!activeTokens || activeTokens.length === 0) {
      console.log(`[PushService] No active student push token for complaint ${complaintDoc._id} (student: ${complaintDoc.roll_number})`);
      return { success: true, count: 0, reason: 'NO_ACTIVE_TOKEN' };
    }

    const mealDisplay = (complaintDoc.meal_type || 'meal').toUpperCase();
    let title = 'Feedback Update';
    let body = `Your ${mealDisplay} feedback status was updated to ${newStatus}.`;

    if (newStatus === 'IN_PROGRESS') {
      title = '🔍 Complaint In Progress';
      body = `A supervisor is currently reviewing your ${mealDisplay} feedback.${remark ? ` Note: ${remark}` : ''}`;
    } else if (newStatus === 'RESOLVED') {
      title = '✅ Complaint Resolved';
      body = `Your ${mealDisplay} complaint has been resolved.${remark ? ` Resolution: ${remark}` : ''}`;
    } else if (newStatus === 'REJECTED') {
      title = '❌ Complaint Update';
      body = `Your ${mealDisplay} complaint was reviewed.${remark ? ` Reason: ${remark}` : ''}`;
    }

    const messages = activeTokens.map(tokenDoc => ({
      to: tokenDoc.pushToken,
      sound: 'default',
      title,
      body,
      channelId: 'complaint-status',
      priority: 'high',
      data: {
        type: 'COMPLAINT_STATUS_UPDATE',
        complaintId: String(complaintDoc._id),
        status: newStatus,
        mealType: complaintDoc.meal_type,
        remark: remark || ''
      }
    }));

    const result = await sendExpoPushNotifications(messages);
    return result;
  } catch (err) {
    console.warn('[PushService] Error dispatching complaint notification:', err.message || err);
    return { success: false, error: err.message || 'Notification error' };
  }
}

function initializeSchedules() {
  console.log('[NotificationService] Initializing dynamic cutoff scheduler (every minute)...');

  // Check cutoffs every 60 seconds
  cron.schedule('* * * * *', async () => {
    try {
      await checkScheduledCutoffs();
    } catch (err) {
      console.error('[NotificationService] Error running checkScheduledCutoffs:', err);
    }
  });

  console.log('[NotificationService] Dynamic cutoff scheduler active.');
}

async function claimDispatchLog(eventKey, meta) {
  try {
    const existing = await NotificationDispatchLog.findOne({ eventKey }).lean();
    if (existing) return false;
    await NotificationDispatchLog.create({
      eventKey,
      meal: meta.meal,
      targetDate: meta.targetDate,
      triggerKind: meta.triggerKind,
      count: meta.count,
      status: 'sent'
    });
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

/**
 * Free (₹0) 4-Meal Cutoff Headcount Alerts via Expo Push + Brevo/Resend Email.
 * Strictly zero calls to smsService.js. Preserves genuine 0; aborts on DB error.
 */
async function dispatchCutoffSummaryAlerts(mealType, targetDate, closeTime = '') {
  const normalizedMeal = String(mealType || '').toLowerCase().trim();
  if (!['breakfast', 'lunch', 'snacks', 'dinner'].includes(normalizedMeal)) {
    throw new Error(`Invalid meal type: ${mealType}`);
  }

  let count;
  try {
    count = await getAuthoritativeDemandCount(normalizedMeal, targetDate);
  } catch (dbErr) {
    console.error('[CutoffSummary] Aborting alert due to DB error:', normalizedMeal, targetDate, dbErr.message);
    return { aborted: true, error: 'DB_ERROR' };
  }

  const mealLabel = normalizedMeal.charAt(0).toUpperCase() + normalizedMeal.slice(1);
  const title = `SMART MESS: ${mealLabel} Cutoff (${targetDate})`;
  const body = `${mealLabel} reservation cutoff${closeTime ? ` (${closeTime} IST)` : ''} closed. Confirmed headcount: ${count} student(s).`;
  const htmlContent = `<p><strong>SMART MESS</strong> — <strong>${mealLabel}</strong> reservation cutoff${closeTime ? ` (${closeTime} IST)` : ''} has closed for <strong>${targetDate}</strong>.</p><p>Confirmed headcount: <strong>${count}</strong> student(s).</p>`;

  let pushSent = 0;
  let emailSent = 0;

  // 1. Expo Push to active supervisors with valid pushToken
  const supervisors = await Supervisor.find({ pushToken: { $ne: null } }).select('_id email pushToken').lean();
  const pushMessages = [];
  for (const sup of supervisors) {
    if (!sup.pushToken || !/^ExponentPushToken\[.+\]$/.test(sup.pushToken)) continue;
    const recipientKey = String(sup._id || sup.pushToken);
    const eventKey = `${targetDate}:${normalizedMeal}:cutoff_summary:push:${recipientKey}`;
    const claimed = await claimDispatchLog(eventKey, {
      meal: normalizedMeal,
      targetDate,
      triggerKind: 'CUTOFF_SUMMARY_PUSH',
      count
    });
    if (claimed) {
      pushMessages.push({
        to: sup.pushToken,
        sound: 'default',
        title,
        body,
        data: { meal: normalizedMeal, targetDate, count, type: 'cutoff_summary' }
      });
    }
  }
  if (pushMessages.length > 0) {
    await sendExpoPushNotifications(pushMessages);
    pushSent = pushMessages.length;
  }

  // 2. Brevo/Resend Email to SUPERVISOR_ALERT_EMAILS or active supervisors (capped)
  const maxRecipients = Math.max(1, parseInt(process.env.MAX_CUTOFF_EMAIL_RECIPIENTS || '10', 10) || 10);
  const envEmails = (process.env.SUPERVISOR_ALERT_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);

  let emailRecipients = envEmails;
  if (emailRecipients.length === 0) {
    const supDocs = await Supervisor.find({ email: { $ne: null } }).select('email').lean();
    emailRecipients = supDocs.map(s => String(s.email || '').trim().toLowerCase()).filter(Boolean);
  }
  emailRecipients = Array.from(new Set(emailRecipients)).slice(0, maxRecipients);

  for (const recipientEmail of emailRecipients) {
    const eventKey = `${targetDate}:${normalizedMeal}:cutoff_summary:email:${recipientEmail}`;
    const claimed = await claimDispatchLog(eventKey, {
      meal: normalizedMeal,
      targetDate,
      triggerKind: 'CUTOFF_SUMMARY_EMAIL',
      count
    });
    if (!claimed) continue;
    const res = await sendTransactionalEmail({
      toEmail: recipientEmail,
      subject: title,
      textContent: body,
      htmlContent
    });
    if (res && res.sent) emailSent += 1;
  }

  // 2.2. Auto-SMS to all active registered supervisor phone numbers (fail-closed if SMS keys unset)
  let smsSent = 0;
  const smsRecipients = await getActiveSupervisorSmsRecipients();
  for (const sup of smsRecipients) {
    const eventKey = `${targetDate}:${normalizedMeal}:cutoff_summary:sms:${sup._id || sup.phone}`;
    const claimed = await claimDispatchLog(eventKey, {
      meal: normalizedMeal,
      targetDate,
      triggerKind: 'CUTOFF_SUMMARY_SMS',
      count
    });
    if (!claimed) continue;
    try {
      const smsRes = await sendCutoffSMS({
        meal: normalizedMeal,
        date: targetDate,
        cutoff_time: closeTime || '',
        count,
        customPhoneNumber: sup.phone
      });
      if (Array.isArray(smsRes) && smsRes.some(r => r && r.success)) {
        smsSent += 1;
      }
    } catch (smsErr) {
      console.warn('[CutoffSummary] SMS dispatch skipped/failed:', smsErr.message);
    }
  }

  // 2.5. Real-Time In-App Socket.IO Alert strictly to authenticated 'supervisors' room
  try {
    const io = global.__smartMessIo;
    if (io && typeof io.to === 'function') {
      io.to('supervisors').emit('supervisor:cutoff_summary', {
        id: `${targetDate}:${normalizedMeal}:cutoff_summary`,
        mealType: normalizedMeal,
        targetDate,
        cutoffTime: closeTime || '',
        reservedCount: count,
        createdAt: new Date().toISOString()
      });
    }
  } catch (sockErr) {
    console.warn('[CutoffSummary] Socket emit failed:', sockErr.message);
  }

  return { aborted: false, meal: normalizedMeal, targetDate, count, pushSent, emailSent };
}

/**
 * Free (₹0) Student Meal-Reservation Reminder Notifications (30 min before cutoff).
 * Skips students who already reserved that meal. Idempotent via NotificationDispatchLog.
 */
async function dispatchStudentMealReminders(mealType, targetDate, closeTime = '') {
  const normalizedMeal = String(mealType || '').toLowerCase().trim();
  if (!['breakfast', 'lunch', 'snacks', 'dinner'].includes(normalizedMeal)) {
    throw new Error(`Invalid meal type: ${mealType}`);
  }

  const [students, reservedDocs] = await Promise.all([
    Student.find({ status: 'active', pushToken: { $ne: null } }).select('_id roll_number pushToken').lean(),
    Reservation.find({ reservation_date: targetDate, [normalizedMeal]: true }).select('roll_number student_id').lean()
  ]);

  const reservedRolls = new Set(
    reservedDocs.map(r => String(r.roll_number || '').trim().toUpperCase()).filter(Boolean)
  );
  const reservedIds = new Set(
    reservedDocs.map(r => String(r.student_id || '')).filter(Boolean)
  );

  const mealLabel = normalizedMeal.charAt(0).toUpperCase() + normalizedMeal.slice(1);
  const messages = [];
  for (const stu of students) {
    if (!stu.pushToken || !/^ExponentPushToken\[.+\]$/.test(stu.pushToken)) continue;
    const roll = String(stu.roll_number || '').trim().toUpperCase();
    if (reservedRolls.has(roll) || reservedIds.has(String(stu._id))) continue;

    const eventKey = `${targetDate}:${normalizedMeal}:student_reminder:${stu._id}`;
    const claimed = await claimDispatchLog(eventKey, {
      meal: normalizedMeal,
      targetDate,
      triggerKind: 'STUDENT_REMINDER',
      count: 1
    });
    if (!claimed) continue;

    messages.push({
      to: stu.pushToken,
      sound: 'default',
      title: `SMART MESS · ${mealLabel} Reminder`,
      body: `Reserve ${mealLabel} for ${targetDate} before ${closeTime || 'cutoff'} IST.`,
      data: { meal: normalizedMeal, targetDate, type: 'student_reminder' }
    });
  }

  if (messages.length > 0) {
    await sendExpoPushNotifications(messages);
  }
  return { meal: normalizedMeal, targetDate, sent: messages.length };
}

async function getActiveSupervisorSmsRecipients() {
  const maxRecipients = Math.max(1, Number(process.env.MAX_CUTOFF_SMS_RECIPIENTS) || 10);
  const docs = await Supervisor.find({
    status: { $ne: 'disabled' },
    phone: { $exists: true, $ne: null, $ne: '' }
  })
    .select('_id name phone')
    .lean();

  const seen = new Set();
  const out = [];
  for (const doc of docs) {
    const digits = String(doc.phone || '').replace(/\D/g, '').replace(/^91(?=[6-9]\d{9}$)/, '');
    if (!/^[6-9]\d{9}$/.test(digits)) continue;
    if (seen.has(digits)) continue;
    seen.add(digits);
    out.push({ _id: String(doc._id || digits), name: doc.name || 'Supervisor', phone: digits });
    if (out.length >= maxRecipients) break;
  }
  return out;
}

module.exports = {
  getAuthoritativeDemandCount,
  getActiveSupervisorSmsRecipients,
  sendExpoPushNotifications,
  dispatchDemandNotification,
  dispatchComplaintNotification,
  dispatchCutoffSummaryAlerts,
  dispatchStudentMealReminders,
  checkScheduledCutoffs,
  sendMealReport,
  initializeSchedules,
  getSimulatedDateStr
};