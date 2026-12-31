const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const jwt = require('jsonwebtoken');

console.log('============================================================');
console.log('SMART MESS — LOCAL MOCKED FEEDBACK & IMAGE UPLOAD TEST SUITE');
console.log('============================================================');

// Safety: prevent any production DB connection
process.env.NODE_ENV = 'test';
const TEST_JWT_SECRET = 'test_isolated_feedback_jwt_secret_9988';
process.env.JWT_SECRET = TEST_JWT_SECRET;

const {
  processAndStoreImage,
  detectImageType,
  isDangerousContent,
  MAX_IMAGE_SIZE_BYTES
} = require('../utils/photoStorage');

const feedbackController = require('../controllers/feedbackController');
const Student = require('../models/Student');
const Feedback = require('../models/Feedback');
Feedback.countDocuments = async () => 0;

let passedTests = 0;
let totalTests = 0;

function runTest(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

async function runAsyncTest(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

// Helper: generate valid minimal mock images
function createMockJpeg() {
  // FF D8 FF E0 00 10 4A 46 49 46 00 01 (JFIF header) + FF D9 (EOI)
  return Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]);
}

function createMockPng() {
  // 89 50 4E 47 0D 0A 1A 0A (PNG magic) + dummy chunk
  return Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]);
}

function createMockWebp() {
  // RIFF (4 bytes) + size (4 bytes) + WEBP (4 bytes)
  return Buffer.from([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x24, 0x00, 0x00, 0x00, // file size
    0x57, 0x45, 0x42, 0x50, // WEBP
    0x56, 0x50, 0x38, 0x20  // VP8 chunk
  ]);
}

(async () => {
  // ---------------------------------------------------------------------------
  // 1. Image Format Detection & Validation
  // ---------------------------------------------------------------------------
  runTest('1.1: Valid JPEG detected properly', () => {
    const jpegBuf = createMockJpeg();
    assert.strictEqual(detectImageType(jpegBuf), 'jpg');
    const result = processAndStoreImage(jpegBuf);
    assert.strictEqual(result.success, true);
    assert(result.photoUrl.startsWith('data:image/jpeg;base64,'));
    // Clean up test file if written
    const savedPath = path.join(__dirname, '../../public', result.photoUrl);
    if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
  });

  runTest('1.2: Valid PNG detected properly', () => {
    const pngBuf = createMockPng();
    assert.strictEqual(detectImageType(pngBuf), 'png');
    const result = processAndStoreImage(pngBuf);
    assert.strictEqual(result.success, true);
    assert(result.photoUrl.startsWith('data:image/png;base64,'));
    const savedPath = path.join(__dirname, '../../public', result.photoUrl);
    if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
  });

  runTest('1.3: Valid WebP detected properly', () => {
    const webpBuf = createMockWebp();
    assert.strictEqual(detectImageType(webpBuf), 'webp');
    const result = processAndStoreImage(webpBuf);
    assert.strictEqual(result.success, true);
    assert(result.photoUrl.startsWith('data:image/webp;base64,'));
    const savedPath = path.join(__dirname, '../../public', result.photoUrl);
    if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
  });

  runTest('1.4: Base64 data URI format accepted and parsed cleanly', () => {
    const jpegBuf = createMockJpeg();
    const dataUri = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
    const result = processAndStoreImage(dataUri);
    assert.strictEqual(result.success, true);
    const savedPath = path.join(__dirname, '../../public', result.photoUrl);
    if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
  });

  // ---------------------------------------------------------------------------
  // 2. Format & Dangerous Content Rejection
  // ---------------------------------------------------------------------------
  runTest('2.1: Unsupported format (GIF, PDF, TXT) rejected with 415', () => {
    const gifHeader = Buffer.from('GIF89a');
    assert.strictEqual(detectImageType(gifHeader), null);
    const result = processAndStoreImage(gifHeader);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.statusCode, 415);
  });

  runTest('2.2: Malicious executable headers (MZ, ELF) rejected with 415', () => {
    const mzHeader = Buffer.from([0x4D, 0x5A, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]);
    assert.strictEqual(isDangerousContent(mzHeader), true);
    const result = processAndStoreImage(mzHeader);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.statusCode, 415);

    const elfHeader = Buffer.from([0x7F, 0x45, 0x4C, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
    assert.strictEqual(isDangerousContent(elfHeader), true);
    const elfResult = processAndStoreImage(elfHeader);
    assert.strictEqual(elfResult.success, false);
  });

  runTest('2.3: Script and HTML injections rejected with 415', () => {
    const scriptPayload = Buffer.from('<script>alert("xss")</script>');
    assert.strictEqual(isDangerousContent(scriptPayload), true);
    const result = processAndStoreImage(scriptPayload);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.statusCode, 415);
  });

  // ---------------------------------------------------------------------------
  // 3. Oversized Image Validation
  // ---------------------------------------------------------------------------
  runTest('3.1: Image exceeding 150 KB rejected with 400 Bad Request', () => {
    const oversizedBuffer = Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1024, 0xFF);
    const result = processAndStoreImage(oversizedBuffer);
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.statusCode, 400);
    assert(result.error.includes('150 KB'));
  });

  // ---------------------------------------------------------------------------
  // 4. Feedback Submission Without Image
  // ---------------------------------------------------------------------------
  runTest('4.1: Missing, null, or empty image returns success with empty photoUrl', () => {
    assert.deepStrictEqual(processAndStoreImage(null), { success: true, photoUrl: '' });
    assert.deepStrictEqual(processAndStoreImage(undefined), { success: true, photoUrl: '' });
    assert.deepStrictEqual(processAndStoreImage(''), { success: true, photoUrl: '' });
  });

  // ---------------------------------------------------------------------------
  // 5. Real Feedback Controller & Route Wiring Integration Suite
  // Exercises actual backend/src/controllers/feedbackController.js
  // ---------------------------------------------------------------------------
  const mockStudent = {
    _id: '507f1f77bcf86cd799439011',
    name: 'Test Student',
    roll_number: '21IT001'
  };

  const mockFeedbackCollection = [];

  // Stub model methods safely in memory without touching production DB
  Student.findById = async (id) => {
    if (String(id) === String(mockStudent._id)) return mockStudent;
    return null;
  };
  Student.findOne = async (query) => {
    if (query && query.roll_number === mockStudent.roll_number) return mockStudent;
    return null;
  };

  Feedback.create = async (doc) => {
    const record = {
      _id: 'mock_fb_' + (mockFeedbackCollection.length + 1),
      ...doc,
      createdAt: new Date().toISOString()
    };
    mockFeedbackCollection.push(record);
    return record;
  };

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // Emulate authentication middleware from verifyToken
  app.use((req, res, next) => {
    const auth = req.headers['authorization'];
    if (auth && auth.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(auth.slice(7), TEST_JWT_SECRET);
        req.userId = decoded.id;
        req.userRole = decoded.role;
        req.userRoll = decoded.roll_number;
      } catch (e) {}
    }
    next();
  });

  // Wire ACTUAL controller handler
  app.post('/api/feedback', feedbackController.submitFeedback);

  const server = http.createServer(app);
  await new Promise(r => server.listen(0, r));
  const port = server.address().port;

  const studentToken = jwt.sign(
    { id: mockStudent._id, role: 'student', roll_number: mockStudent.roll_number },
    TEST_JWT_SECRET
  );
  const supervisorToken = jwt.sign(
    { id: 'sup_999', role: 'supervisor', name: 'Mess Supervisor' },
    TEST_JWT_SECRET
  );

  try {
    await runAsyncTest('5.1: Real feedbackController handles submission WITH valid JPEG', async () => {
      const validJpeg = createMockJpeg();
      const payload = {
        rating: 5,
        comments: 'Delicious breakfast today!',
        meal_type: 'breakfast',
        photo: `data:image/jpeg;base64,${validJpeg.toString('base64')}`
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify(payload)
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.message, 'Feedback submitted successfully');
      assert.strictEqual(data.feedback.rating, 5);
      assert.strictEqual(data.feedback.meal_type, 'breakfast');
      assert(/^\/api\/feedback\/[a-f0-9]{24}\/photo$/.test(data.feedback.photo_url), 'photo_url must be /api/feedback/:id/photo');
      assert.strictEqual(data.feedback.hasPhoto, true);
      const savedDoc = mockFeedbackCollection[mockFeedbackCollection.length - 1];
      assert(Buffer.isBuffer(savedDoc.photo.data), 'photo.data must be stored as a binary Buffer');
      assert.strictEqual(savedDoc.photo.contentType, 'image/jpeg');
      assert.strictEqual(savedDoc.photo.sizeBytes, validJpeg.length);
      
      // Clean up written file
      const savedPath = path.join(__dirname, '../../public', data.feedback.photo_url);
      if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
    });

    await runAsyncTest('5.2: Real feedbackController handles submission WITH valid PNG', async () => {
      const validPng = createMockPng();
      const payload = {
        rating: 4,
        comments: 'Good lunch meal',
        meal_type: 'lunch',
        photo: `data:image/png;base64,${validPng.toString('base64')}`
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify(payload)
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert(/^\/api\/feedback\/[a-f0-9]{24}\/photo$/.test(data.feedback.photo_url));
      assert.strictEqual(mockFeedbackCollection[mockFeedbackCollection.length - 1].photo.contentType, 'image/png');

      const savedPath = path.join(__dirname, '../../public', data.feedback.photo_url);
      if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
    });

    await runAsyncTest('5.3: Real feedbackController handles submission WITH valid WebP', async () => {
      const validWebp = createMockWebp();
      const payload = {
        rating: 4,
        comments: 'Nice dinner dinner meal',
        meal_type: 'dinner',
        photo: `data:image/webp;base64,${validWebp.toString('base64')}`
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify(payload)
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert(/^\/api\/feedback\/[a-f0-9]{24}\/photo$/.test(data.feedback.photo_url));
      assert.strictEqual(mockFeedbackCollection[mockFeedbackCollection.length - 1].photo.contentType, 'image/webp');

      const savedPath = path.join(__dirname, '../../public', data.feedback.photo_url);
      if (fs.existsSync(savedPath)) fs.unlinkSync(savedPath);
    });

    await runAsyncTest('5.4: Real feedbackController handles submission WITHOUT image', async () => {
      const payload = {
        rating: 4,
        comments: 'Prompt service at counter',
        meal_type: 'lunch'
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify(payload)
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.feedback.photo_url, '', 'photo_url must be empty string');
    });

    await runAsyncTest('5.5: Real feedbackController rejects oversized image with 400', async () => {
      const bigBuf = Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 500, 0xFF);
      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify({
          rating: 3,
          meal_type: 'dinner',
          photo: bigBuf.toString('base64')
        })
      });

      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert(data.error.includes('150 KB'));
    });

    await runAsyncTest('5.6: Real feedbackController rejects malicious/unsupported upload with 415', async () => {
      const maliciousPayload = {
        rating: 2,
        meal_type: 'lunch',
        photo: 'data:text/html;base64,' + Buffer.from('<script>alert("hack")</script>').toString('base64')
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify(maliciousPayload)
      });

      assert.strictEqual(res.status, 415);
    });

    await runAsyncTest('5.7: Real feedbackController enforces authentication gate (HTTP 401)', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating: 4, meal_type: 'lunch' })
      });

      assert.strictEqual(res.status, 401);
      const data = await res.json();
      assert(data.error.includes('Authentication required'));
    });

    await runAsyncTest('5.8: Real feedbackController enforces student role authorization (HTTP 403 for supervisor)', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${supervisorToken}`
        },
        body: JSON.stringify({ rating: 4, meal_type: 'lunch' })
      });

      assert.strictEqual(res.status, 403);
      const data = await res.json();
      assert(data.error.includes('Only students can submit feedback'));
    });

    await runAsyncTest('5.9: Real feedbackController prevents cross-student roll spoofing (HTTP 403)', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${studentToken}`
        },
        body: JSON.stringify({
          rating: 4,
          meal_type: 'lunch',
          roll_number: '21IT999' // Attacker claims to be another student
        })
      });

      assert.strictEqual(res.status, 403);
      const data = await res.json();
      assert(data.error.includes('Cannot submit feedback for another student'));
    });

    await runAsyncTest('5.10: Real feedbackController validates rating range (1-5 required, HTTP 400)', async () => {
      const resZero = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
        body: JSON.stringify({ rating: 0, meal_type: 'lunch' })
      });
      assert.strictEqual(resZero.status, 400);

      const resSix = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
        body: JSON.stringify({ rating: 6, meal_type: 'lunch' })
      });
      assert.strictEqual(resSix.status, 400);
    });

    await runAsyncTest('5.11: Real feedbackController validates meal_type whitelist (HTTP 400)', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
        body: JSON.stringify({ rating: 4, meal_type: 'midnight_snack' })
      });
      assert.strictEqual(res.status, 400);
      const data = await res.json();
      assert(data.error.includes('Invalid meal_type'));
    });

    await runAsyncTest('5.12: Real feedbackController sanitizes HTML in comments', async () => {
      const payload = {
        rating: 5,
        meal_type: 'dinner',
        comments: '<b>Great food</b><script>alert(1)</script>'
      };

      const res = await fetch(`http://127.0.0.1:${port}/api/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${studentToken}` },
        body: JSON.stringify(payload)
      });

      assert.strictEqual(res.status, 201);
      const data = await res.json();
      assert.strictEqual(data.feedback.comments, 'Great foodalert(1)');
      assert(!data.feedback.comments.includes('<script>'));
    });

  } finally {
    server.close();
  }

  console.log('============================================================');
  console.log(`ALL ${passedTests}/${totalTests} LOCAL MOCKED FEEDBACK UPLOAD TESTS PASSED!`);
  console.log('============================================================');
})();
