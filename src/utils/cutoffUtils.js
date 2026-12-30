/**
 * Canonical SMART MESS IST (Asia/Kolkata, +05:30) cutoff date resolver.
 * - Breakfast cutoff is ALWAYS on D - 1 (previous day night).
 * - Lunch, Snacks, and Dinner cutoffs are ALWAYS on D (same selected day).
 */
function shiftIsoDate(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function getEffectiveCutoffDate(meal, targetDate) {
  const normalizedMeal = String(meal || '').toLowerCase().trim();
  if (normalizedMeal === 'breakfast') {
    return shiftIsoDate(targetDate, -1);
  }
  return targetDate;
}

const DEFAULT_MEAL_CUTOFFS = {
  breakfast: '22:00',
  lunch: '09:00',
  snacks: '15:00',
  dinner: '18:00',
};

function evaluateMealCutoff(meal, targetDate, closeTime, now = new Date()) {
  const normalizedMeal = String(meal || '').toLowerCase().trim();
  const effectiveTime = closeTime || DEFAULT_MEAL_CUTOFFS[normalizedMeal] || '22:00';
  const effectiveDate = getEffectiveCutoffDate(normalizedMeal, targetDate);
  const cutoffIso = `${effectiveDate}T${effectiveTime}:00.000+05:30`;
  const cutoffMs = new Date(cutoffIso).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const isClosed = nowMs >= cutoffMs;
  return {
    meal: normalizedMeal,
    targetDate,
    effectiveCutoffDate: effectiveDate,
    cutoffTime: effectiveTime,
    cutoffIso,
    isClosed,
    status: isClosed ? 'CLOSED' : 'OPEN',
  };
}

module.exports = {
  shiftIsoDate,
  getEffectiveCutoffDate,
  evaluateMealCutoff,
  DEFAULT_MEAL_CUTOFFS,
};
