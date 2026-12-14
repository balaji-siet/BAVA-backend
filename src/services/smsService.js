const mongoose = require('mongoose');
const Supervisor = require('../models/Supervisor');
const SMSLog = require('../models/SMSLog');
const { normalizeIndianPhoneNumber } = require('../utils/phoneUtils');
const { getIndiaDateString, getIndiaTimeString } = require('../utils/dateUtils');

/**
 * Multi-Provider Real SMS Dispatcher
 * Supports: Twilio, Fast2SMS, MSG91
 * Authoritative: Returns accepted=false with clear error if unconfigured or rejected.
 */

function getConfiguredSMSProvider() {
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER) {
    return 'twilio';
  }
  if (process.env.FAST2SMS_API_KEY) {
    return 'fast2sms';
  }
  if (process.env.MSG91_AUTH_KEY) {
    return 'msg91';
  }
  return null;
}

async function getSupervisorPhoneNumbers() {
  try {
    const supervisors = await Supervisor.find({ mobile_number: { $exists: true, $ne: '' } });
    if (supervisors.length > 0) {
      return supervisors.map(s => s.mobile_number).filter(Boolean);
    }
  } catch (e) {
    console.error('[SMS] Error fetching supervisor phone numbers:', e.message);
  }
  return [process.env.SUPERVISOR_MOBILE || '8015667502'];
}

function formatDateDisplay(dateStr) {
  try {
    const dateObj = new Date(dateStr + 'T00:00:00');
    return dateObj.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch (e) {
    return dateStr;
  }
}

/**
 * Dispatches an SMS message using the configured real SMS provider.
 * Never fakes success if credentials are missing or call fails.
 */
async function dispatchSMS({ to, messageBody, metadata = {} }) {
  const norm = normalizeIndianPhoneNumber(to);
  if (!norm.isValid) {
    return {
      accepted: false,
      status: 'failed',
      provider: 'none',
      error: norm.error,
      recipient: to
    };
  }

  const configuredProvider = getConfiguredSMSProvider();
  if (!configuredProvider) {
    const unconfiguredErr = 'SMS provider not configured on server (missing TWILIO, FAST2SMS, or MSG91 credentials).';
    console.warn(`[SMS DISPATCH BLOCKED] ${unconfiguredErr}`);
    return {
      accepted: false,
      status: 'failed',
      provider: 'none',
      error: unconfiguredErr,
      recipient: norm.e164
    };
  }

  const provider = configuredProvider;
  let accepted = false;
  let status = 'failed';
  let messageId = null;
  let errorDetails = '';

  try {
    if (provider === 'twilio') {
      const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
      const params = new URLSearchParams({
        To: norm.e164,
        From: process.env.TWILIO_PHONE_NUMBER,
        Body: messageBody
      });
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: params.toString()
        }
      );
      const resData = await response.json();
      if (response.ok && resData.sid) {
        accepted = true;
        status = 'sent';
        messageId = resData.sid;
      } else {
        accepted = false;
        status = 'failed';
        errorDetails = resData.message || `Twilio error HTTP ${response.status}`;
      }
    } else if (provider === 'fast2sms') {
      const response = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          'authorization': process.env.FAST2SMS_API_KEY,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          route: 'v3',
          sender_id: 'TXTIND',
          message: messageBody,
          language: 'english',
          flash: 0,
          numbers: norm.national
        })
      });
      const resData = await response.json();
      if (resData && (resData.return === true || resData.status_code === 200)) {
        accepted = true;
        status = 'sent';
        messageId = resData.request_id || `F2S_${Date.now()}`;
      } else {
        accepted = false;
        status = 'failed';
        errorDetails = (resData && resData.message)
          ? (Array.isArray(resData.message) ? resData.message.join(', ') : String(resData.message))
          : 'Fast2SMS dispatch rejected';
      }
    } else if (provider === 'msg91') {
      const response = await fetch('https://api.msg91.com/api/v2/sendsms', {
        method: 'POST',
        headers: {
          'authkey': process.env.MSG91_AUTH_KEY,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          sender: process.env.MSG91_SENDER_ID || 'SMESS',
          route: '4',
          country: '91',
          sms: [{ message: messageBody, to: [norm.national] }]
        })
      });
      const resData = await response.json();
      if (resData && (resData.type === 'success' || resData.status === 'success')) {
        accepted = true;
        status = 'sent';
        messageId = resData.request_id || resData.message || `MSG91_${Date.now()}`;
      } else {
        accepted = false;
        status = 'failed';
        errorDetails = resData?.message || 'MSG91 dispatch rejected';
      }
    }
  } catch (err) {
    accepted = false;
    status = 'failed';
    errorDetails = err.message || 'Network error communicating with SMS provider';
  }

  // Save SMS Log to MongoDB only if active connection
  try {
    if (mongoose && mongoose.connection && mongoose.connection.readyState === 1) {
      const log = new SMSLog({
      meal: (metadata.meal || 'other').toLowerCase(),
      reservation_count: metadata.count || 0,
      date: metadata.date || getIndiaDateString(),
      cutoff_time: metadata.cutoff_time || getIndiaTimeString(),
      sent_to: norm.e164,
      status: status,
      provider: provider,
      message_id: messageId || '',
      message_body: messageBody,
      error_details: errorDetails
    });
    await log.save();
    }
  } catch (dbErr) {
    console.warn('[SMS LOG DB WARNING]:', dbErr.message);
  }

  return {
    accepted,
    status,
    provider,
    messageId,
    recipient: norm.e164,
    error: errorDetails || undefined
  };
}

async function sendCutoffSMS({ meal, date, cutoff_time, count, customPhoneNumber }) {
  const dateFormatted = formatDateDisplay(date);
  const mealTitle = meal.charAt(0).toUpperCase() + meal.slice(1);
  const messageBody = `SMART MESS\nReservation Closed\n\nMeal:\n${mealTitle}\n\nDate:\n${dateFormatted}\n\nReservation Closed:\n${cutoff_time}\n\nTotal Students Reserved:\n${count}\n\nPlease prepare food for approximately ${count} students.\n\nSMART MESS System`;

  console.log(`\n====================================================`);
  console.log(`[SMS DISPATCH] Triggered for ${mealTitle} on ${date}`);
  console.log(`[SMS BODY]:\n${messageBody}`);
  console.log(`====================================================\n`);

  const phoneNumbers = customPhoneNumber
    ? [customPhoneNumber]
    : await getSupervisorPhoneNumbers();

  const results = [];
  for (const phone of phoneNumbers) {
    const res = await dispatchSMS({
      to: phone,
      messageBody,
      metadata: {
        meal,
        date,
        cutoff_time,
        count
      }
    });
    results.push(res);
  }

  return results;
}

module.exports = {
  getConfiguredSMSProvider,
  dispatchSMS,
  sendCutoffSMS,
  getSupervisorPhoneNumbers,
  normalizeIndianPhoneNumber,
  formatDateDisplay
};
