const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const RESEND_API_URL = 'https://api.resend.com/emails';
const DEFAULT_TIMEOUT_MS = 10000;

function getNormalizedConfig() {
  const rawProvider = (process.env.EMAIL_API_PROVIDER || '').trim().toLowerCase();
  const provider = rawProvider === 'brevo' || rawProvider === 'resend' ? rawProvider : 'none';
  const apiKey = (process.env.EMAIL_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || '').trim().toLowerCase();
  const fromName = (process.env.EMAIL_FROM_NAME || 'SMART MESS').trim() || 'SMART MESS';
  return { provider, apiKey, from, fromName };
}

function isEmailOtpConfigured() {
  const { provider, apiKey, from } = getNormalizedConfig();
  return Boolean((provider === 'brevo' || provider === 'resend') && apiKey && from);
}

/**
 * Non-secret provider status safe for supervisor-only /api/diagnostics.
 */
function getEmailProviderStatus() {
  const { provider, apiKey, from } = getNormalizedConfig();
  return {
    emailProviderConfigured: Boolean((provider === 'brevo' || provider === 'resend') && apiKey && from),
    emailProvider: provider,
  };
}

/**
 * Send password-reset / verification OTP via HTTPS REST Email API (Brevo or Resend).
 * Never uses outbound SMTP (ports 25/465/587 are blocked on Render Free).
 * Fail-closed: enforces 10s AbortController timeout and never logs/returns secrets or OTPs.
 */
async function sendEmailOtp({ toEmail, otp, rollNumber }, fetchImpl = global.fetch, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const { provider, apiKey, from, fromName } = getNormalizedConfig();
  const recipient = typeof toEmail === 'string' ? toEmail.trim().toLowerCase() : '';
  const cleanOtp = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';

  if (!recipient || !cleanOtp) {
    return { sent: false, provider, error: 'Missing recipient or OTP' };
  }

  if (!isEmailOtpConfigured()) {
    return { sent: false, provider, error: 'Email OTP provider not configured' };
  }

  const safeLabel = rollNumber ? String(rollNumber).trim() : 'your account';
  const subject = 'SMART MESS Password Reset OTP';
  const textContent = `Your SMART MESS password reset OTP for ${safeLabel} is ${cleanOtp}. It expires in 10 minutes.`;
  const htmlContent = `<p>Your <strong>SMART MESS</strong> password reset OTP for <strong>${safeLabel.replace(/[&<>"']/g, '')}</strong> is:</p><h2 style="letter-spacing:4px;">${cleanOtp.replace(/[^0-9A-Za-z]/g, '')}</h2><p>This code expires in 10 minutes. If you did not request this, you can safely ignore this email.</p>`;

  return sendTransactionalEmail({ toEmail: recipient, subject, textContent, htmlContent }, fetchImpl, timeoutMs);
}

/**
 * Send a transactional email via HTTPS REST Email API (Brevo or Resend).
 * Never uses outbound SMTP (ports 25/465/587 are blocked on Render Free).
 * Fail-closed: enforces 10s AbortController timeout and never logs/returns secrets or OTPs.
 */
async function sendTransactionalEmail({ toEmail, subject, textContent, htmlContent }, fetchImpl = global.fetch, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const { provider, apiKey, from, fromName } = getNormalizedConfig();
  const recipient = typeof toEmail === 'string' ? toEmail.trim().toLowerCase() : '';
  const cleanSubject = typeof subject === 'string' ? subject.trim() : '';

  if (!recipient || !cleanSubject || (!textContent && !htmlContent)) {
    return { sent: false, provider, error: 'Missing recipient, subject, or content' };
  }

  if (!isEmailOtpConfigured()) {
    return { sent: false, provider, error: 'Email provider not configured' };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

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
          sender: { email: from, name: fromName },
          to: [{ email: recipient }],
          subject: cleanSubject,
          htmlContent,
          textContent,
        }),
        signal: controller ? controller.signal : undefined,
      });
    } else {
      response = await fetchImpl(RESEND_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `${fromName} <${from}>`,
          to: [recipient],
          subject: cleanSubject,
          html: htmlContent,
          text: textContent,
        }),
        signal: controller ? controller.signal : undefined,
      });
    }

    if (!response || !response.ok) {
      const statusCode = response ? response.status : 'NO_RESPONSE';
      console.warn('[EMAIL_OTP] Provider rejected dispatch:', provider, statusCode);
      return { sent: false, provider, error: `HTTP ${statusCode}` };
    }

    return { sent: true, provider };
  } catch (err) {
    const isTimeout = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    const safeError = isTimeout ? 'Email provider timeout' : 'Email OTP network error';
    console.warn('[EMAIL_OTP] Dispatch failed:', provider, safeError);
    return { sent: false, provider, error: safeError };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  BREVO_API_URL,
  RESEND_API_URL,
  DEFAULT_TIMEOUT_MS,
  isEmailOtpConfigured,
  getEmailProviderStatus,
  sendEmailOtp,
  sendTransactionalEmail,
};
