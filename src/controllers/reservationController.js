const crypto = require("crypto");
const Reservation = require("../models/Reservation");
const Student = require("../models/Student");
const IdempotencyKey = require("../models/IdempotencyKey");
const { validateStudentDeviceBinding, validateStudentMealPasswordIfProvided } = require("./reservationDeviceController");
const { getIndiaDateString, getIndiaTomorrowDateString } = require("../utils/dateUtils");
const { invalidateSettingsCache, getSettingsVersion } = require("./mealSettingsController");
const { getBusinessNow, getMealWindowSnapshot, getReservationWindowStatus, MEALS, DATE_RE } = require("../utils/reservationWindow");

// Helper to get time
function getCurrentTime() {
  return getBusinessNow();
}

// Strict calendar date validation (YYYY-MM-DD)

function computePayloadHash(payload) {
  const normalized = {
    date: payload.date || '',
    roll_number: payload.roll_number || '',
    breakfast: payload.breakfast !== undefined ? Boolean(payload.breakfast) : null,
    lunch: payload.lunch !== undefined ? Boolean(payload.lunch) : null,
    snacks: payload.snacks !== undefined ? Boolean(payload.snacks) : null,
    dinner: payload.dinner !== undefined ? Boolean(payload.dinner) : null,
    meal_type: payload.meal_type ? String(payload.meal_type).toLowerCase().trim() : null
  };
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function isValidDateString(dateStr) {
  if (typeof dateStr !== "string" || !DATE_RE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dateObj = new Date(Date.UTC(y, m - 1, d));
  return dateObj.getUTCFullYear() === y && dateObj.getUTCMonth() === m - 1 && dateObj.getUTCDate() === d;
}

// Check deadline constraints
async function isWindowOpen(mealType, dateStr) {
  const status = await getReservationWindowStatus(mealType, dateStr);
  return status.allowed;
}



// Create or update meal reservations atomically with idempotency support and deadline enforcement
const saveReservations = async (req, res) => {
  const studentId = req.userId;
  const date = req.body.date || req.body.reservation_date || getIndiaDateString();
  const { breakfast, lunch, snacks, dinner, meal_type } = req.body;
  const operationId = req.headers["x-operation-id"] || req.headers["idempotency-key"] || req.body.operation_id;

  // 1. Strict date format & calendar validation
  if (!isValidDateString(date)) {
    return res.status(400).json({ code: "INVALID_DATE", error: "Valid date (YYYY-MM-DD) is required" });
  }

  let scopedKey = null;
  let acquiredLock = false;
  let mutationCommitted = false;

  try {
    // 2. Perform identity, device-binding and ownership authorization BEFORE returning or checking cached results
    const deviceOk = await validateStudentDeviceBinding(req, res);
    if (!deviceOk) return;
    const passwordOk = await validateStudentMealPasswordIfProvided(req, res);
    if (!passwordOk) return;

    // 3. Authorization check: students can only mutate their own records
    let rollNumber = req.userRoll;
    if (req.userRole === "student") {
      if (req.body.roll_number && req.body.roll_number !== req.userRoll) {
        return res.status(403).json({ error: "Access denied. Cannot modify reservations for another student." });
      }
      rollNumber = req.userRoll;
    } else {
      rollNumber = req.body.roll_number || req.userRoll;
    }

    if (!rollNumber && studentId) {
      const student = await Student.findById(studentId).select("roll_number").lean();
      rollNumber = student ? student.roll_number : "UNKNOWN";
    }
    rollNumber = rollNumber || "UNKNOWN";

    // 4. Determine intended state for each meal
    const intended = {};
    if (breakfast !== undefined) intended.breakfast = Boolean(breakfast);
    if (lunch !== undefined) intended.lunch = Boolean(lunch);
    if (snacks !== undefined) intended.snacks = Boolean(snacks);
    if (dinner !== undefined) intended.dinner = Boolean(dinner);

    const normMeal = meal_type ? String(meal_type).toLowerCase().trim() : null;
    if (normMeal && MEALS.includes(normMeal)) {
      intended[normMeal] = true;
    }

    // 5. Scoped Idempotency Processing - scoped strictly to authenticated principal and operation type (SAVE)
    if (operationId) {
      const cleanOpId = String(operationId).trim();
      scopedKey = `${rollNumber}:SAVE:${cleanOpId}`;
      const payloadHash = computePayloadHash({ date, roll_number: rollNumber, breakfast, lunch, snacks, dinner, meal_type });

      let existingKey = null;
      try {
        existingKey = await IdempotencyKey.findOne({ scopedKey }).lean();
      } catch (findErr) {
        // FAIL CLOSED: Never continue to reservation mutation on idempotency lookup error
        console.error("[Idempotency FAIL-CLOSED] Lookup failed:", findErr.message);
        return res.status(503).json({
          code: "IDEMPOTENCY_UNAVAILABLE",
          error: "Idempotency lookup failed. Operation halted to prevent duplicate mutations."
        });
      }

      if (existingKey) {
        if (existingKey.requestHash && existingKey.requestHash !== payloadHash) {
          return res.status(409).json({
            code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
            error: "Idempotency key has already been used with a different request payload."
          });
        }
        if (existingKey.status === "COMPLETED") {
          console.log(`[Idempotency] Returning cached response for scopedKey: ${scopedKey}`);
          return res.status(existingKey.statusCode || 200).json(existingKey.response);
        }
        return res.status(409).json({
          code: "IDEMPOTENCY_IN_PROGRESS",
          error: "A concurrent request with this operation ID is currently in progress."
        });
      }

      // Atomically acquire lock
      try {
        await IdempotencyKey.create({
          key: cleanOpId,
          principal: rollNumber,
          opType: "SAVE",
          scopedKey,
          requestHash: payloadHash,
          status: "IN_PROGRESS",
          response: null,
          statusCode: 200
        });
        acquiredLock = true;
      } catch (createErr) {
        if (createErr && (createErr.code === 11000 || createErr.name === "MongoServerError")) {
          let raceRecord = null;
          try {
            raceRecord = await IdempotencyKey.findOne({ scopedKey }).lean();
          } catch (raceFindErr) {
            console.error("[Idempotency FAIL-CLOSED] Race lookup failed:", raceFindErr.message);
            return res.status(503).json({
              code: "IDEMPOTENCY_UNAVAILABLE",
              error: "Idempotency race resolution failed. Operation halted."
            });
          }

          if (raceRecord) {
            if (raceRecord.requestHash && raceRecord.requestHash !== payloadHash) {
              return res.status(409).json({
                code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
                error: "Idempotency key has already been used with a different request payload."
              });
            }
            if (raceRecord.status === "COMPLETED") {
              return res.status(raceRecord.statusCode || 200).json(raceRecord.response);
            }
            return res.status(409).json({
              code: "IDEMPOTENCY_IN_PROGRESS",
              error: "A concurrent request with this operation ID is currently in progress."
            });
          }
        }
        // FAIL CLOSED on any unexpected lock creation error
        console.error("[Idempotency FAIL-CLOSED] Lock acquisition failed:", createErr.message);
        return res.status(503).json({
          code: "IDEMPOTENCY_LOCK_FAILED",
          error: "Failed to establish idempotency lock. Operation halted to prevent duplicate mutations."
        });
      }
    }

    // 6. Fetch existing reservation to detect state transitions
    const existingRes = await Reservation.findOne({ roll_number: rollNumber, reservation_date: date }).lean();

    // Identify which meals are changing or being requested
    const mealsToEnforce = new Set();
    for (const m of MEALS) {
      if (intended[m] !== undefined) {
        const currentVal = existingRes ? Boolean(existingRes[m]) : false;
        if (intended[m] !== currentVal || (intended[m] === true && !existingRes)) {
          mealsToEnforce.add(m);
        }
      }
    }

    if (mealsToEnforce.size === 0 && Object.keys(intended).length === 0) {
      if (scopedKey && acquiredLock) {
        await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
      }
      return res.status(400).json({ code: "NO_MEAL_SELECTED", error: "Select at least one meal to reserve." });
    }

    // 7. Enforce window status on all changing/requested meals
    for (const m of mealsToEnforce) {
      const status = await getReservationWindowStatus(m, date);
      if (!status.allowed) {
        if (scopedKey && acquiredLock) {
          await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
        }
        const isCancelling = intended[m] === false;
        const actionWord = isCancelling ? "Cancellation" : "Reservation";
        return res.status(403).json({
          code: status.code,
          error: `${actionWord} for ${m} closed: ${status.message}`,
          meal: m,
          date,
          window: {
            openDate: status.openDate || null,
            closeDate: status.closeDate || null,
            openTime: status.settings?.[m]?.open_time || null,
            closeTime: status.settings?.[m]?.close_time || null,
            boundary: "cutoff_inclusive"
          }
        });
      }
    }

    // 8. Build atomic update payload
    const updateFields = {};
    if (studentId) updateFields.student_id = studentId;
    if (rollNumber && rollNumber !== "UNKNOWN") updateFields.roll_number = rollNumber;
    for (const m of MEALS) {
      if (intended[m] !== undefined) {
        updateFields[m] = intended[m];
      }
    }

    // Atomic findOneAndUpdate with upsert (retry once on transient E11000 race)
    let reservationDoc;
    try {
      reservationDoc = await Reservation.findOneAndUpdate(
        { roll_number: rollNumber, reservation_date: date },
        { $set: updateFields },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
      );
    } catch (upsertErr) {
      if (upsertErr && upsertErr.code === 11000) {
        reservationDoc = await Reservation.findOneAndUpdate(
          { roll_number: rollNumber, reservation_date: date },
          { $set: updateFields },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
        );
      } else {
        throw upsertErr;
      }
    }
    mutationCommitted = true;

    invalidateSettingsCache();

    const responseData = { message: "Reservations saved successfully", reservation: reservationDoc };

    if (scopedKey && acquiredLock) {
      try {
        await IdempotencyKey.updateOne(
          { scopedKey },
          {
            $set: {
              status: "COMPLETED",
              response: responseData,
              statusCode: 200
            }
          }
        );
      } catch (saveIdemErr) {
        console.error("[Idempotency CRITICAL] Failed to mark completed after commit:", saveIdemErr.message);
        // Do NOT delete lock: the mutation has already committed to MongoDB.
      }
    }

    return res.status(200).json(responseData);
  } catch (error) {
    if (scopedKey && acquiredLock && !mutationCommitted) {
      await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
    }
    console.error("Reservation Error Details:", error);
    res.status(500).json({ error: "Database error saving reservation" });
  }
};

// Cancel reservation endpoint atomically with deadline enforcement
const cancelReservation = async (req, res) => {
  const studentId = req.userId;
  const { date, meal_type } = req.body;
  const operationId = req.headers["x-operation-id"] || req.headers["idempotency-key"] || req.body.operation_id;

  // 1. Strict date format & calendar validation
  if (!isValidDateString(date)) {
    return res.status(400).json({ code: "INVALID_DATE", error: "Valid date (YYYY-MM-DD) is required" });
  }

  let scopedKey = null;
  let acquiredLock = false;
  let mutationCommitted = false;

  try {
    // 2. Perform identity, device-binding and ownership authorization BEFORE returning or checking cached results
    const deviceOk = await validateStudentDeviceBinding(req, res);
    if (!deviceOk) return;
    const passwordOk = await validateStudentMealPasswordIfProvided(req, res);
    if (!passwordOk) return;

    // 3. Authorization check
    let rollNumber = req.userRoll;
    if (req.userRole === "student") {
      if (req.body.roll_number && req.body.roll_number !== req.userRoll) {
        return res.status(403).json({ error: "Access denied. Cannot cancel reservations for another student." });
      }
      rollNumber = req.userRoll;
    } else {
      rollNumber = req.body.roll_number || req.userRoll;
    }

    if (!rollNumber && studentId) {
      const student = await Student.findById(studentId).select("roll_number").lean();
      rollNumber = student ? student.roll_number : "UNKNOWN";
    }
    rollNumber = rollNumber || "UNKNOWN";

    // 4. Scoped Idempotency Processing - scoped strictly to authenticated principal and operation type (CANCEL)
    if (operationId) {
      const cleanOpId = String(operationId).trim();
      scopedKey = `${rollNumber}:CANCEL:${cleanOpId}`;
      const payloadHash = computePayloadHash({ date, roll_number: rollNumber, meal_type });

      let existingKey = null;
      try {
        existingKey = await IdempotencyKey.findOne({ scopedKey }).lean();
      } catch (findErr) {
        // FAIL CLOSED: Never continue to cancellation mutation on idempotency lookup error
        console.error("[Idempotency FAIL-CLOSED] Lookup failed on cancel:", findErr.message);
        return res.status(503).json({
          code: "IDEMPOTENCY_UNAVAILABLE",
          error: "Idempotency lookup failed. Operation halted to prevent duplicate mutations."
        });
      }

      if (existingKey) {
        if (existingKey.requestHash && existingKey.requestHash !== payloadHash) {
          return res.status(409).json({
            code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
            error: "Idempotency key has already been used with a different request payload."
          });
        }
        if (existingKey.status === "COMPLETED") {
          console.log(`[Idempotency] Returning cached response for cancel scopedKey: ${scopedKey}`);
          return res.status(existingKey.statusCode || 200).json(existingKey.response);
        }
        return res.status(409).json({
          code: "IDEMPOTENCY_IN_PROGRESS",
          error: "A concurrent request with this operation ID is currently in progress."
        });
      }

      try {
        await IdempotencyKey.create({
          key: cleanOpId,
          principal: rollNumber,
          opType: "CANCEL",
          scopedKey,
          requestHash: payloadHash,
          status: "IN_PROGRESS",
          response: null,
          statusCode: 200
        });
        acquiredLock = true;
      } catch (createErr) {
        if (createErr && (createErr.code === 11000 || createErr.name === "MongoServerError")) {
          let raceRecord = null;
          try {
            raceRecord = await IdempotencyKey.findOne({ scopedKey }).lean();
          } catch (raceFindErr) {
            console.error("[Idempotency FAIL-CLOSED] Race lookup failed on cancel:", raceFindErr.message);
            return res.status(503).json({
              code: "IDEMPOTENCY_UNAVAILABLE",
              error: "Idempotency race resolution failed. Operation halted."
            });
          }

          if (raceRecord) {
            if (raceRecord.requestHash && raceRecord.requestHash !== payloadHash) {
              return res.status(409).json({
                code: "IDEMPOTENCY_PAYLOAD_MISMATCH",
                error: "Idempotency key has already been used with a different request payload."
              });
            }
            if (raceRecord.status === "COMPLETED") {
              return res.status(raceRecord.statusCode || 200).json(raceRecord.response);
            }
            return res.status(409).json({
              code: "IDEMPOTENCY_IN_PROGRESS",
              error: "A concurrent request with this operation ID is currently in progress."
            });
          }
        }
        // FAIL CLOSED
        console.error("[Idempotency FAIL-CLOSED] Lock creation failed on cancel:", createErr.message);
        return res.status(503).json({
          code: "IDEMPOTENCY_LOCK_FAILED",
          error: "Failed to establish idempotency lock. Operation halted to prevent duplicate mutations."
        });
      }
    }

    // 5. Fetch existing reservation to know which meals are actually reserved
    const existingRes = await Reservation.findOne({ roll_number: rollNumber, reservation_date: date }).lean();

    const normMeal = meal_type ? String(meal_type).toLowerCase().trim() : null;
    const mealsToCancel = [];
    if (normMeal) {
      if (!MEALS.includes(normMeal)) {
        if (scopedKey && acquiredLock) {
          await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
        }
        return res.status(400).json({ code: "INVALID_MEAL", error: "Invalid meal type specified for cancellation." });
      }
      mealsToCancel.push(normMeal);
    } else {
      if (existingRes) {
        for (const m of MEALS) {
          if (existingRes[m]) mealsToCancel.push(m);
        }
      }
    }

    // 6. Enforce cutoff on each meal being cancelled
    for (const meal of mealsToCancel) {
      const status = await getReservationWindowStatus(meal, date);
      if (!status.allowed) {
        if (scopedKey && acquiredLock) {
          await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
        }
        return res.status(403).json({
          code: status.code,
          error: `Cannot cancel ${meal}: ${status.message}`,
          meal,
          date,
          window: {
            openDate: status.openDate || null,
            closeDate: status.closeDate || null,
            openTime: status.settings?.[meal]?.open_time || null,
            closeTime: status.settings?.[meal]?.close_time || null,
            boundary: "cutoff_inclusive"
          }
        });
      }
    }

    const updateFields = {};
    if (normMeal) {
      updateFields[normMeal] = false;
    } else {
      updateFields.breakfast = false;
      updateFields.lunch = false;
      updateFields.snacks = false;
      updateFields.dinner = false;
    }

    const reservationDoc = await Reservation.findOneAndUpdate(
      { roll_number: rollNumber, reservation_date: date },
      { $set: updateFields },
      { returnDocument: "after" }
    );
    mutationCommitted = true;

    invalidateSettingsCache();

    const responseData = { message: "Reservations cancelled successfully", reservation: reservationDoc };

    if (scopedKey && acquiredLock) {
      try {
        await IdempotencyKey.updateOne(
          { scopedKey },
          {
            $set: {
              status: "COMPLETED",
              response: responseData,
              statusCode: 200
            }
          }
        );
      } catch (saveIdemErr) {
        console.error("[Idempotency CRITICAL] Failed to mark cancel completed after commit:", saveIdemErr.message);
        // Do NOT delete lock: the mutation has already committed to MongoDB.
      }
    }

    return res.status(200).json(responseData);
  } catch (error) {
    if (scopedKey && acquiredLock && !mutationCommitted) {
      await IdempotencyKey.deleteOne({ scopedKey }).catch(() => {});
    }
    console.error("Cancel reservations error:", error);
    res.status(500).json({ error: "Database connection failed" });
  }
};

// Get reservations for a specific date
const getReservationsByDate = async (req, res) => {
  const studentId = req.userId;
  const date = req.query.date || getIndiaDateString(getCurrentTime());

  try {
    let rollNumber = req.userRoll || req.query.roll_number;
    if (!rollNumber && studentId) {
      const student = await Student.findById(studentId).select("roll_number").lean();
      rollNumber = student ? student.roll_number : req.query.roll_number;
    }

    const queryConditions = [];
    if (rollNumber) queryConditions.push({ roll_number: rollNumber, reservation_date: date });
    if (studentId) queryConditions.push({ student_id: studentId, reservation_date: date });

    const query = queryConditions.length > 0 ? { $or: queryConditions } : { reservation_date: date };

    const reservationDoc = await Reservation.findOne(query).lean();

    const reservations = {
      breakfast: reservationDoc ? Boolean(reservationDoc.breakfast) : false,
      lunch: reservationDoc ? Boolean(reservationDoc.lunch) : false,
      snacks: reservationDoc ? Boolean(reservationDoc.snacks) : false,
      dinner: reservationDoc ? Boolean(reservationDoc.dinner) : false
    };

    const MealSettings = require("../models/MealSettings");
    const { DEFAULT_TIMINGS } = require("../utils/reservationWindow");
    let settings = await MealSettings.findOne({ date }).lean();
    if (!settings) {
      settings = {
        date,
        ...DEFAULT_TIMINGS,
        updatedBy: "System Default"
      };
    }
    const windowDetails = getMealWindowSnapshot(settings, date, getCurrentTime());
    const windows = {
      breakfast: windowDetails.breakfast ? windowDetails.breakfast.open : false,
      lunch: windowDetails.lunch ? windowDetails.lunch.open : false,
      snacks: windowDetails.snacks ? windowDetails.snacks.open : false,
      dinner: windowDetails.dinner ? windowDetails.dinner.open : false
    };

    const updatedAt = settings?.updatedAt ? new Date(settings.updatedAt).toISOString() : undefined;
    res.status(200).json({
      date,
      reservations,
      windows,
      windowDetails,
      settings,
      settingsVersion: getSettingsVersion(),
      updatedAt,
      hasReserved: Boolean(reservationDoc),
      serverTime: getCurrentTime().toISOString()
    });
  } catch (error) {
    console.error("Fetch reservations by date error:", error);
    res.status(500).json({ error: "Database connection failed" });
  }
};

// Get complete history
const getReservationsHistory = async (req, res) => {
  const studentId = req.userId;

  try {
    let rollNumber = req.userRoll || req.query.roll_number;
    if (!rollNumber && studentId) {
      const student = await Student.findById(studentId).select("roll_number").lean();
      rollNumber = student ? student.roll_number : req.query.roll_number;
    }

    const queryConditions = [];
    if (studentId) queryConditions.push({ student_id: studentId });
    if (rollNumber) queryConditions.push({ roll_number: rollNumber });

    const query = queryConditions.length > 0 ? { $or: queryConditions } : {};

    const reservations = await Reservation.find(query).sort({ reservation_date: -1 }).lean();

    res.status(200).json(reservations);
  } catch (error) {
    console.error("Fetch reservations history error:", error);
    res.status(500).json({ error: "Database connection failed" });
  }
};

const getDebugInfo = async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(403).json({ error: "Debug timing endpoint is disabled in production." });
  }

  const now = getCurrentTime();
  const dateStr = now.toISOString().split("T")[0];
  
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = getIndiaTomorrowDateString(now);

  res.status(200).json({
    currentTime: now.toISOString(),
    localString: now.toLocaleString(),
    offsetHours: parseInt(process.env.DEBUG_TIME_OFFSET_HRS || "0", 10),
    windowsToday: {
      date: dateStr,
      lunch: await isWindowOpen("lunch", dateStr),
      snacks: await isWindowOpen("snacks", dateStr),
      dinner: await isWindowOpen("dinner", dateStr)
    },
    windowsTomorrow: {
      date: tomorrowStr,
      breakfast: await isWindowOpen("breakfast", tomorrowStr)
    }
  });
};

module.exports = {
  saveReservations,
  getReservationsByDate,
  getReservationsHistory,
  getDebugInfo,
  cancelReservation,
  isWindowOpen,
  isValidDateString
};
