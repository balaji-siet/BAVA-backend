const assert = require('assert');
const Feedback = require('../models/Feedback');
const Student = require('../models/Student');
const feedbackController = require('../controllers/feedbackController');

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  [PASS] ${name}`);
  passed += 1;
}

(async () => {
  console.log('============================================================');
  console.log('SMART MESS — DAILY 2-IMAGE QUOTA (IST) UNIT TEST SUITE');
  console.log('============================================================');

  const validJpeg = 'data:image/jpeg;base64,' + Buffer.from([
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00
  ]).toString('base64');

  const origCount = Feedback.countDocuments;
  const origCreate = Feedback.create;
  const origFindById = Student.findById;
  const origFindOne = Student.findOne;

  const docs = [];
  Feedback.countDocuments = async (query) => {
    return docs.filter((d) => {
      const matchOwner = query.$or.some(
        (c) => (c.student_id && String(d.student_id) === String(c.student_id)) ||
               (c.roll_number && d.roll_number === c.roll_number)
      );
      const hasPhoto = Boolean(d.photo_url);
      const inRange = (!query.createdAt?.$gte || d.createdAt >= query.createdAt.$gte) &&
                      (!query.createdAt?.$lte || d.createdAt <= query.createdAt.$lte);
      return matchOwner && hasPhoto && inRange;
    }).length;
  };
  Feedback.create = async (doc) => {
    const saved = { _id: `fb_${docs.length + 1}`, ...doc, createdAt: new Date() };
    docs.push(saved);
    return saved;
  };
  Student.findById = async () => null;
  Student.findOne = async ({ roll_number }) => ({ _id: `stu_${roll_number}`, roll_number, name: `Name ${roll_number}` });

  const makeRes = () => {
    const out = { statusCode: 200, body: null };
    return {
      status(code) { out.statusCode = code; return this; },
      json(b) { out.body = b; return out; },
      out,
    };
  };

  try {
    await test('1. IST day bounds cover 00:00:00.000 to 23:59:59.999 +05:30', async () => {
      const b1 = feedbackController.getIstDayBounds(new Date('2026-12-30T10:00:00.000Z'));
      const b2 = feedbackController.getIstDayBounds(new Date('2026-12-31T00:00:00.000Z'));
      assert.strictEqual(b1.endUtc.getTime() - b1.startUtc.getTime(), 86399999);
      assert.ok(b2.startUtc.getTime() > b1.endUtc.getTime());
    });

    await test('2. 1st image upload succeeds (used: 1, remaining: 1)', async () => {
      const res = makeRes();
      await feedbackController.submitFeedback(
        { userId: 's1', userRole: 'student', userRoll: '25CY001', body: { rating: 4, meal_type: 'lunch', photo: validJpeg } },
        res
      );
      assert.strictEqual(res.out.statusCode, 201);
      assert.strictEqual(res.out.body.dailyImagesUsed, 1);
      assert.strictEqual(res.out.body.dailyImagesRemaining, 1);
    });

    await test('3. 2nd image upload succeeds (used: 2, remaining: 0)', async () => {
      const res = makeRes();
      await feedbackController.submitFeedback(
        { userId: 's1', userRole: 'student', userRoll: '25CY001', body: { rating: 5, meal_type: 'dinner', photo: validJpeg } },
        res
      );
      assert.strictEqual(res.out.statusCode, 201);
      assert.strictEqual(res.out.body.dailyImagesUsed, 2);
      assert.strictEqual(res.out.body.dailyImagesRemaining, 0);
    });

    await test('4. 3rd image upload rejected with 429 DAILY_IMAGE_LIMIT_REACHED', async () => {
      const res = makeRes();
      await feedbackController.submitFeedback(
        { userId: 's1', userRole: 'student', userRoll: '25CY001', body: { rating: 3, meal_type: 'snacks', photo: validJpeg } },
        res
      );
      assert.strictEqual(res.out.statusCode, 429);
      assert.strictEqual(res.out.body.code, 'DAILY_IMAGE_LIMIT_REACHED');
      assert.strictEqual(res.out.body.dailyImagesRemaining, 0);
    });

    await test('5. Text-only feedback after hitting limit still succeeds', async () => {
      const res = makeRes();
      await feedbackController.submitFeedback(
        { userId: 's1', userRole: 'student', userRoll: '25CY001', body: { rating: 4, meal_type: 'breakfast', comments: 'Good food' } },
        res
      );
      assert.strictEqual(res.out.statusCode, 201);
    });

    await test('6. Different student has independent 2-image quota', async () => {
      const res = makeRes();
      await feedbackController.submitFeedback(
        { userId: 's2', userRole: 'student', userRoll: '25CY002', body: { rating: 4, meal_type: 'lunch', photo: validJpeg } },
        res
      );
      assert.strictEqual(res.out.statusCode, 201);
      assert.strictEqual(res.out.body.dailyImagesUsed, 1);
      assert.strictEqual(res.out.body.dailyImagesRemaining, 1);
    });
  } finally {
    Feedback.countDocuments = origCount;
    Feedback.create = origCreate;
    Student.findById = origFindById;
    Student.findOne = origFindOne;
  }

  console.log('============================================================');
  console.log(`DAILY IMAGE QUOTA TESTS: ${passed} PASSED`);
  console.log('============================================================');
})();
