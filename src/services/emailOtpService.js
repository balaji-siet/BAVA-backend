const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const RESEND_API_URL = 'https://api.resend.com/emails';

function isEmailOtpConfigured() {
  const provider = (process.env.EMAIL_API_PROVIDER || '').trim().toLowerCase();
  const apiKey = (process.env.EMAIL_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || '').trim();
  return Boolean((provider === 'brevo' || provider === 'resend') && apiKey && from);
}

/**
 * Send password-reset OTP via HTTPS REST Email API (Brevo or Resend).
 * Fail-closed: never throws raw secrets; returns { sent, provider, error }.
 */
async function sendEmailOtp({ toEmail, otp, rollNumber }, fetchImpl = global.fetch) {
  const provider = (process.env.EMAIL_API_PROVIDER || '').trim().toLowerCase();
  const apiKey = (process.env.EMAIL_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || '').trim();

  if (!toEmail || !otp) {
    return { sent: false, provider: provider || 'none', error: 'Missing recipient or OTP' };
  }

  if (!isEmailOtpConfigured()) {
    return { sent: false, provider: provider || 'none', error: 'Email OTP provider not configured' };
  }

  const subject = 'SMART MESS Password Reset OTP';
  const textContent = `Your SMART MESS password reset OTP for ${rollNumber || 'your account'} is ${otp}. It expires in 10 minutes.`;

  try {
    let response;
    if (provider === 'brevo') {
      response = await fetchImpl(BREVO_API_URL, {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { email: from, name: 'SMART MESS' },
          to: [{ email: toEmail }],
          subject,
          textContent,
        }),
      });
    } else {
      response = await fetchImpl(RESEND_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [toEmail],
          subject,
          text: textContent,
        }),
      });
    }

    if (!response.ok) {
      return { sent: false, provider, error: `HTTP ${response.status}` };
    }

    return { sent: true, provider };
  } catch (err) {
    return { sent: false, provider, error: err.message || 'Email OTP network error' };
  }
}

module.exports = {
  BREVO_API_URL,
  RESEND_API_URL,
  isEmailOtpConfigured,
  sendEmailOtp,
};
