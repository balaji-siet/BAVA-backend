const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const MAX_BATCH_SIZE = 100;

function isValidExpoPushToken(token) {
  return typeof token === 'string' && /^ExponentPushToken\[.+\]$/.test(token.trim());
}

/**
 * Dispatch Expo push notifications in batches of up to 100.
 * Non-blocking: catches errors and returns a summary without throwing.
 */
async function sendExpoPushBatch(messages, fetchImpl = global.fetch) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { sent: 0, batches: 0, errors: [] };
  }

  const validMessages = messages.filter((m) => m && isValidExpoPushToken(m.to));
  if (validMessages.length === 0) {
    return { sent: 0, batches: 0, errors: [] };
  }

  let sent = 0;
  let batches = 0;
  const errors = [];

  for (let i = 0; i < validMessages.length; i += MAX_BATCH_SIZE) {
    const chunk = validMessages.slice(i, i + MAX_BATCH_SIZE);
    batches += 1;
    try {
      const response = await fetchImpl(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(chunk),
      });
      if (!response.ok) {
        errors.push(`Expo Push HTTP ${response.status}`);
      } else {
        sent += chunk.length;
      }
    } catch (err) {
      errors.push(err.message || 'Expo Push network error');
    }
  }

  return { sent, batches, errors };
}

async function sendMealCutoffReminders(tokens, { title, body, data = {} }, fetchImpl = global.fetch) {
  const messages = (tokens || [])
    .filter(isValidExpoPushToken)
    .map((to) => ({
      to: to.trim(),
      sound: 'default',
      title,
      body,
      data,
    }));

  return sendExpoPushBatch(messages, fetchImpl);
}

module.exports = {
  EXPO_PUSH_URL,
  MAX_BATCH_SIZE,
  isValidExpoPushToken,
  sendExpoPushBatch,
  sendMealCutoffReminders,
};
