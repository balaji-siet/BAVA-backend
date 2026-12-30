const MealSettings = require('../models/MealSettings');
const Reservation = require('../models/Reservation');
const SMSLog = require('../models/SMSLog');
const readCache = require('../utils/readCache');
const { sendCutoffSMS } = require('../services/smsService');
const { getIndiaDateString, getIndiaTomorrowDateString } = require('../utils/dateUtils');
const { getBusinessNow, getMealWindowSnapshot } = require('../utils/reservationWindow');
const { DEFAULT_MEAL_CUTOFFS, getEffectiveCutoffDate } = require('../utils/cutoffUtils');

const DEFAULT_TIMINGS = {
  breakfast: { open_time: '06:00', close_time: DEFAULT_MEAL_CUTOFFS.breakfast, enabled: true, sms_sent: false },
  lunch: { open_time: '10:30', close_time: '13:00', enabled: true, sms_sent: false },
  snacks: { open_time: '13:00', close_time: '15:00', enabled: true, sms_sent: false },
  dinner: { open_time: '17:00', close_time: '20:00', enabled: true, sms_sent: false }
};

function getTodayDateString() {
  return getIndiaDateString();
}

function getTomorrowDateString() {
  return getIndiaTomorrowDateString();
}

let cachedTodaySettingsData = null;
let cachedTodaySettingsTime = 0;
let settingsVersion = 1;

function bumpSettingsVersion() {
  settingsVersion += 1;
  return settingsVersion;
}

function getSettingsVersion() {
  return settingsVersion;
}

function invalidateSettingsCache() {
  cachedTodaySettingsData = null;
  cachedTodaySettingsTime = 0;
  bumpSettingsVersion();
  // Synchronously clear ALL related read caches so Supervisor edits propagate immediately.
  readCache.invalidatePrefix('schedule:');
  readCache.invalidatePrefix('counts:');
  readCache.invalidatePrefix('menu:');
  readCache.invalidatePrefix('dashboard:');
  readCache.invalidatePrefix('reservations:');
  readCache.invalidatePrefix('analytics:');
  readCache.invalidatePrefix('leaderboard:');
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function validateMealWindow(meal, window) {
  if (!window) return null;
  if (window.open_time !== undefined && !TIME_RE.test(window.open_time)) {
    return `${meal} opening time must use HH:mm format.`;
  }
  if (window.close_time !== undefined && !TIME_RE.test(window.close_time)) {
    return `${meal} cutoff time must use HH:mm format.`;
  }
  return null;
}

// GET /api/meal-settings/today
const getTodaySettings = async (req, res) => {
  try {
    const todayStr = getTodayDateString();
    const cacheKey = `schedule:today:${todayStr}`;
    const cached = readCache.get(cacheKey);

    if (cached) {
      return res.status(200).json({
        settings: cached.settings,
        reservationCounts: cached.reservationCounts,
        windowDetails: cached.windowDetails,
        version: cached.version || settingsVersion,
        updatedAt: cached.settings?.updatedAt || new Date().toISOString(),
        currentTime: new Date().toLocaleTimeString('en-US', { hour12: false })
      });
    }

    const [existingSettings, counts] = await Promise.all([
      MealSettings.findOne({ date: todayStr }).lean(),
      getReservationCountsForDate(todayStr),
    ]);
    let settings = existingSettings;

    if (!settings) {
      const newSettings = new MealSettings({
        date: todayStr,
        breakfast: DEFAULT_TIMINGS.breakfast,
        lunch: DEFAULT_TIMINGS.lunch,
        snacks: DEFAULT_TIMINGS.snacks,
        dinner: DEFAULT_TIMINGS.dinner,
        updatedBy: 'System Default'
      });
      settings = (await newSettings.save()).toObject();
    }

    const windowDetails = getMealWindowSnapshot(settings, todayStr, getBusinessNow());
    const version = settingsVersion;
    const updatedAt = settings?.updatedAt ? new Date(settings.updatedAt).toISOString() : new Date().toISOString();

    const payload = { date: todayStr, settings, reservationCounts: counts, windowDetails, version, updatedAt };
    cachedTodaySettingsData = payload;
    cachedTodaySettingsTime = Date.now();
    readCache.set(cacheKey, payload, 20000);

    res.status(200).json({
      settings,
      reservationCounts: counts,
      windowDetails,
      version,
      updatedAt,
      currentTime: new Date().toLocaleTimeString('en-US', { hour12: false })
    });
  } catch (err) {
    console.error('Error fetching today settings:', err);
    res.status(500).json({ error: 'Failed to fetch meal settings' });
  }
};

// GET /api/meal-settings/:date
const getSettingsByDate = async (req, res) => {
  try {
    const dateStr = req.params.date || getTodayDateString();
    const [existingSettings, counts] = await Promise.all([
      MealSettings.findOne({ date: dateStr }).lean(),
      getReservationCountsForDate(dateStr),
    ]);
    let settings = existingSettings;

    if (!settings) {
      const newSettings = new MealSettings({
        date: dateStr,
        breakfast: DEFAULT_TIMINGS.breakfast,
        lunch: DEFAULT_TIMINGS.lunch,
        snacks: DEFAULT_TIMINGS.snacks,
        dinner: DEFAULT_TIMINGS.dinner,
        updatedBy: 'System Default'
      });
      settings = (await newSettings.save()).toObject();
    }

    const windowDetails = getMealWindowSnapshot(settings, dateStr, getBusinessNow());
    const updatedAt = settings?.updatedAt ? new Date(settings.updatedAt).toISOString() : new Date().toISOString();

    res.status(200).json({
      settings,
      reservationCounts: counts,
      windowDetails,
      version: settingsVersion,
      updatedAt
    });
  } catch (err) {
    console.error('Error fetching date settings:', err);
    res.status(500).json({ error: 'Failed to fetch date meal settings' });
  }
};

// POST /api/meal-settings (Supervisor Update)
const saveSettings = async (req, res) => {
  try {
    const { date, breakfast, lunch, snacks, dinner } = req.body;
    const targetDate = date || getTodayDateString();
    for (const [meal, window] of Object.entries({ breakfast, lunch, snacks, dinner })) {
      const error = validateMealWindow(meal, window);
      if (error) {
        return res.status(400).json({ code: 'INVALID_SCHEDULE', error });
      }
    }

    let settingsDoc = await MealSettings.findOne({ date: targetDate });

    if (!settingsDoc) {
      settingsDoc = new MealSettings({ date: targetDate });
    }

    if (breakfast) {
      if (breakfast.open_time) settingsDoc.breakfast.open_time = breakfast.open_time;
      if (breakfast.close_time) settingsDoc.breakfast.close_time = breakfast.close_time;
      if (breakfast.open_date !== undefined) settingsDoc.breakfast.open_date = breakfast.open_date;
      if (breakfast.close_date !== undefined) settingsDoc.breakfast.close_date = breakfast.close_date;
      if (breakfast.enabled !== undefined) settingsDoc.breakfast.enabled = Boolean(breakfast.enabled);
    }

    if (lunch) {
      if (lunch.open_time) settingsDoc.lunch.open_time = lunch.open_time;
      if (lunch.close_time) settingsDoc.lunch.close_time = lunch.close_time;
      if (lunch.open_date !== undefined) settingsDoc.lunch.open_date = lunch.open_date;
      if (lunch.close_date !== undefined) settingsDoc.lunch.close_date = lunch.close_date;
      if (lunch.enabled !== undefined) settingsDoc.lunch.enabled = Boolean(lunch.enabled);
    }

    if (snacks) {
      if (snacks.open_time) settingsDoc.snacks.open_time = snacks.open_time;
      if (snacks.close_time) settingsDoc.snacks.close_time = snacks.close_time;
      if (snacks.open_date !== undefined) settingsDoc.snacks.open_date = snacks.open_date;
      if (snacks.close_date !== undefined) settingsDoc.snacks.close_date = snacks.close_date;
      if (snacks.enabled !== undefined) settingsDoc.snacks.enabled = Boolean(snacks.enabled);
    }

    if (dinner) {
      if (dinner.open_time) settingsDoc.dinner.open_time = dinner.open_time;
      if (dinner.close_time) settingsDoc.dinner.close_time = dinner.close_time;
      if (dinner.open_date !== undefined) settingsDoc.dinner.open_date = dinner.open_date;
      if (dinner.close_date !== undefined) settingsDoc.dinner.close_date = dinner.close_date;
      if (dinner.enabled !== undefined) settingsDoc.dinner.enabled = Boolean(dinner.enabled);
    }

    settingsDoc.updatedBy = req.userRoll || 'Supervisor';
    await settingsDoc.save();
    invalidateSettingsCache();

    console.log(`[MEAL SETTINGS] Updated for date: ${targetDate} (v${settingsVersion})`);

    res.status(200).json({
      message: 'Meal reservation schedule saved successfully',
      settings: settingsDoc,
      version: settingsVersion,
      updatedAt: settingsDoc.updatedAt ? new Date(settingsDoc.updatedAt).toISOString() : new Date().toISOString()
    });
  } catch (err) {
    console.error('Error saving meal settings:', err);
    res.status(500).json({ error: 'Failed to save meal settings' });
  }
};

// POST /api/meal-settings/copy-tomorrow
const copyTodayToTomorrow = async (req, res) => {
  try {
    const todayStr = getTodayDateString();
    const tomorrowStr = getTomorrowDateString();

    let todaySettings = await MealSettings.findOne({ date: todayStr });
    if (!todaySettings) {
      todaySettings = DEFAULT_TIMINGS;
    }

    let tomorrowDoc = await MealSettings.findOne({ date: tomorrowStr });
    if (!tomorrowDoc) {
      tomorrowDoc = new MealSettings({ date: tomorrowStr });
    }

    tomorrowDoc.breakfast = {
      open_time: todaySettings.breakfast.open_time,
      close_time: todaySettings.breakfast.close_time,
      open_date: tomorrowStr,
      close_date: tomorrowStr,
      enabled: todaySettings.breakfast.enabled,
      sms_sent: false
    };

    tomorrowDoc.lunch = {
      open_time: todaySettings.lunch.open_time,
      close_time: todaySettings.lunch.close_time,
      open_date: tomorrowStr,
      close_date: tomorrowStr,
      enabled: todaySettings.lunch.enabled,
      sms_sent: false
    };

    if (todaySettings.snacks) {
      tomorrowDoc.snacks = {
        open_time: todaySettings.snacks.open_time,
        close_time: todaySettings.snacks.close_time,
        open_date: tomorrowStr,
        close_date: tomorrowStr,
        enabled: todaySettings.snacks.enabled,
        sms_sent: false
      };
    }

    tomorrowDoc.dinner = {
      open_time: todaySettings.dinner.open_time,
      close_time: todaySettings.dinner.close_time,
      open_date: tomorrowStr,
      close_date: tomorrowStr,
      enabled: todaySettings.dinner.enabled,
      sms_sent: false
    };

    tomorrowDoc.updatedBy = 'Copied from Today';
    await tomorrowDoc.save();
    invalidateSettingsCache();

    res.status(200).json({
      message: "Copied today's schedule to tomorrow successfully",
      settings: tomorrowDoc,
      version: settingsVersion,
      updatedAt: tomorrowDoc.updatedAt ? new Date(tomorrowDoc.updatedAt).toISOString() : new Date().toISOString()
    });
  } catch (err) {
    console.error('Error copying schedule to tomorrow:', err);
    res.status(500).json({ error: 'Failed to copy schedule to tomorrow' });
  }
};

// POST /api/meal-settings/reset-default
const resetToDefault = async (req, res) => {
  try {
    const targetDate = req.body.date || getTodayDateString();

    let settingsDoc = await MealSettings.findOne({ date: targetDate });
    if (!settingsDoc) {
      settingsDoc = new MealSettings({ date: targetDate });
    }

    settingsDoc.breakfast = { ...DEFAULT_TIMINGS.breakfast };
    settingsDoc.lunch = { ...DEFAULT_TIMINGS.lunch };
    settingsDoc.snacks = { ...DEFAULT_TIMINGS.snacks };
    settingsDoc.dinner = { ...DEFAULT_TIMINGS.dinner };
    settingsDoc.updatedBy = 'Reset to Default';

    await settingsDoc.save();
    invalidateSettingsCache();

    res.status(200).json({
      message: 'Reset reservation schedule to default timings',
      settings: settingsDoc
    });
  } catch (err) {
    console.error('Error resetting settings to default:', err);
    res.status(500).json({ error: 'Failed to reset settings to default' });
  }
};

// Helper: Count live reservations from MongoDB using index-covered countDocuments
async function getReservationCountsForDate(dateStr) {
  try {
    const [breakfast, lunch, snacks, dinner] = await Promise.all([
      Reservation.countDocuments({ reservation_date: dateStr, breakfast: true }),
      Reservation.countDocuments({ reservation_date: dateStr, lunch: true }),
      Reservation.countDocuments({ reservation_date: dateStr, snacks: true }),
      Reservation.countDocuments({ reservation_date: dateStr, dinner: true })
    ]);

    return { breakfast, lunch, snacks, dinner, total: breakfast + lunch + snacks + dinner };
  } catch (e) {
    return { breakfast: 0, lunch: 0, snacks: 0, dinner: 0, total: 0 };
  }
}

// Background Task: Check cut-offs and send SMS automatically
async function checkCutoffsAndSendSMS() {
  try {
    const now = new Date();
    const todayStr = getTodayDateString();
    const currentHours = String(now.getHours()).padStart(2, '0');
    const currentMinutes = String(now.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${currentHours}:${currentMinutes}`;

    let settings = await MealSettings.findOne({ date: todayStr });
    if (!settings) return;

    const meals = ['breakfast', 'lunch', 'snacks', 'dinner'];
    const counts = await getReservationCountsForDate(todayStr);

    for (const meal of meals) {
      const window = settings[meal];
      if (!window || !window.enabled || window.sms_sent) continue;

      // Check if current time has passed or reached the close_time
      if (currentTimeStr >= window.close_time) {
        console.log(`[AUTOMATIC CUT-OFF] ${meal.toUpperCase()} reservation closed at ${window.close_time}. Sending SMS...`);

        const mealCount = counts[meal] || 0;
        await sendCutoffSMS({
          meal,
          date: todayStr,
          cutoff_time: window.close_time,
          count: mealCount
        });

        // Mark sms_sent to prevent duplicate SMS
        settings[meal].sms_sent = true;
        await settings.save();
      }
    }
  } catch (err) {
    console.error('[CUT-OFF BACKGROUND ERROR]:', err);
  }
}

// GET /api/sms/logs
const getSMSLogs = async (req, res) => {
  try {
    const logs = await SMSLog.find().sort({ createdAt: -1 }).limit(50).lean();
    res.status(200).json(logs);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch SMS logs' });
  }
};

module.exports = {
  getTodaySettings,
  getSettingsByDate,
  saveSettings,
  copyTodayToTomorrow,
  resetToDefault,
  checkCutoffsAndSendSMS,
  getSMSLogs,
  invalidateSettingsCache,
  getSettingsVersion
};
