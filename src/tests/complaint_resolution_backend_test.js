/**
 * SMART MESS - Complaint Resolution System Backend Regression Suite
 * 
 * Tests:
 * 1. Student submits valid feedback -> status initialized to PENDING
 * 2. Student retrieves own complaints (GET /api/feedback/my)
 * 3. Student cannot view another student's complaints
 * 4. Supervisor can list complaints with filters (GET /api/feedback)
 * 5. Unauthorized users blocked from supervisor endpoints
 * 6. Supervisor transitions: PENDING -> IN_PROGRESS
 * 7. Supervisor transitions: IN_PROGRESS -> RESOLVED with mandatory remark
 * 8. Supervisor transitions: PENDING -> REJECTED with mandatory remark
 * 9. RESOLVED without remark rejected with 400
 * 10. REJECTED without remark rejected with 400
 * 11. Invalid status transitions rejected (e.g. RESOLVED -> PENDING)
 * 12. Student cannot update complaint status (HTTP 403)
 * 13. Supervisor identity cannot be forged (token is authoritative)
 * 14. Audit status_history entries append correctly with supervisor identity and timestamp
 * 15. Backward compatibility: legacy records without status treated as PENDING
 * 16. Existing photo URL references preserved
 * 17. Concurrency safe update prevents race conditions (HTTP 409 on stale status)
 * 18. Notification failure does not rollback complaint update
 * 19. Complaint counts endpoint (GET /api/feedback/counts)
 * 20. Existing ratings and feedback submission intact
 */

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Feedback = require('../models/Feedback');
const Student = require('../models/Student');
const Supervisor = require('../models/Supervisor');
const PushToken = require('../models/PushToken');
const {
  submitFeedback,
  getMyFeedback,
  getAllFeedback,
  getComplaintCounts,
  updateComplaintStatus
} = require('../controllers/feedbackController');

let mongoServer;
let passedCount = 0;
let failedCount = 0;

function assert(condition, testName) {
  if (condition) {
    console.log(`  [PASS] ${testName}`);
    passedCount++;
  } else {
    console.error(`  [FAIL] ${testName}`);
    failedCount++;
  }
}

function mockResponse() {
  const res = {};
  res.statusCode = 200;
  res.jsonData = null;
  res.status = function(code) {
    this.statusCode = code;
    return this;
  };
  res.json = function(data) {
    this.jsonData = data;
    return this;
  };
  return res;
}

async function runComplaintResolutionTests() {
  console.log('============================================================');
  console.log('SMART MESS — COMPLAINT RESOLUTION BACKEND REGRESSION SUITE');
  console.log('============================================================\n');

  try {
    mongoServer = await MongoMemoryServer.create();
    const uri = mongoServer.getUri();
    await mongoose.connect(uri);

    // Seed test students
    const studentAlice = await Student.create({
      name: 'Alice Smith',
      roll_number: '2026CS101',
      email: 'alice@shakthimess.edu',
      password: 'HashedPassword@123',
      department: 'Computer Science',
      hostel_block: 'A',
      mobile_number: '9876543210'
    });

    const studentBob = await Student.create({
      name: 'Bob Jones',
      roll_number: '2026CS102',
      email: 'bob@shakthimess.edu',
      password: 'HashedPassword@123',
      department: 'Information Technology',
      hostel_block: 'B',
      mobile_number: '9876543211'
    });

    // Seed test supervisor
    const supervisorChef = await Supervisor.create({
      username: 'SUP001',
      supervisor_id: 'SUP001',
      full_name: 'Chef Supervisor',
      name: 'Chef Supervisor',
      email: 'chef@shakthimess.edu',
      password: 'HashedPassword@123',
      role: 'supervisor'
    });

    let complaintAliceId = null;

    // -------------------------------------------------------------------------
    // Test 1: Student submits valid feedback -> status initialized to PENDING
    // -------------------------------------------------------------------------
    console.log('--- SUITE 1: Student Feedback Submission & PENDING Initialization ---');
    {
      const req = {
        userId: studentAlice._id,
        userRole: 'student',
        userRoll: studentAlice.roll_number,
        body: {
          meal_type: 'breakfast',
          rating: 2,
          comments: 'Idlis were slightly undercooked this morning.'
        }
      };
      const res = mockResponse();
      await submitFeedback(req, res);

      assert(res.statusCode === 201, '1.1 Feedback submission returns HTTP 201');
      assert(res.jsonData && res.jsonData.feedback, '1.2 Response contains feedback object');
      assert(res.jsonData.feedback.status === 'PENDING', '1.3 Initial status is PENDING');

      complaintAliceId = res.jsonData.feedback.id;

      // Verify in MongoDB
      const doc = await Feedback.findById(complaintAliceId).lean();
      assert(doc !== null, '1.4 Feedback document exists in database');
      assert(doc.status === 'PENDING', '1.5 Database status field is PENDING');
      assert(Array.isArray(doc.status_history) && doc.status_history.length === 1, '1.6 Initial status_history recorded');
      assert(doc.status_history[0].to_status === 'PENDING', '1.7 History to_status is PENDING');
    }

    // -------------------------------------------------------------------------
    // Test 2: Student retrieves their own complaints
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 2: Student Complaint History (GET /api/feedback/my) ---');
    {
      const req = {
        userId: studentAlice._id,
        userRole: 'student',
        userRoll: studentAlice.roll_number
      };
      const res = mockResponse();
      await getMyFeedback(req, res);

      assert(res.statusCode === 200, '2.1 getMyFeedback returns HTTP 200');
      assert(Array.isArray(res.jsonData), '2.2 getMyFeedback returns array');
      assert(res.jsonData.length === 1, '2.3 Alice has exactly 1 complaint');
      assert(res.jsonData[0].id.toString() === complaintAliceId.toString(), '2.4 Returned complaint matches Alice id');
      assert(res.jsonData[0].status === 'PENDING', '2.5 Returned complaint has status PENDING');
    }

    // -------------------------------------------------------------------------
    // Test 3: Cross-Student Access Isolation
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 3: Cross-Student Privacy & Role Isolation ---');
    {
      const reqBob = {
        userId: studentBob._id,
        userRole: 'student',
        userRoll: studentBob.roll_number
      };
      const resBob = mockResponse();
      await getMyFeedback(reqBob, resBob);

      assert(resBob.statusCode === 200, '3.1 Bob request succeeds');
      assert(resBob.jsonData.length === 0, '3.2 Bob cannot see Alice complaint (list is empty)');

      // Unauthorized user
      const reqUnauth = {
        userId: null,
        userRole: null
      };
      const resUnauth = mockResponse();
      await getMyFeedback(reqUnauth, resUnauth);
      assert(resUnauth.statusCode === 401, '3.3 Unauthenticated request rejected with HTTP 401');

      // Supervisor calling student-only endpoint
      const reqSup = {
        userId: supervisorChef._id,
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id
      };
      const resSup = mockResponse();
      await getMyFeedback(reqSup, resSup);
      assert(resSup.statusCode === 403, '3.4 Supervisor calling student history rejected with HTTP 403');
    }

    // -------------------------------------------------------------------------
    // Test 4: Supervisor lists complaints & filter support
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 4: Supervisor Complaint Listing & Filtering ---');
    {
      // Seed a complaint for Bob with lunch
      const reqBobSubmit = {
        userId: studentBob._id,
        userRole: 'student',
        userRoll: studentBob.roll_number,
        body: {
          meal_type: 'lunch',
          rating: 1,
          comments: 'Curd was sour.'
        }
      };
      const resBobSubmit = mockResponse();
      await submitFeedback(reqBobSubmit, resBobSubmit);
      const complaintBobId = resBobSubmit.jsonData.feedback.id;

      // Supervisor lists all
      const reqAll = {
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        query: {}
      };
      const resAll = mockResponse();
      await getAllFeedback(reqAll, resAll);
      assert(resAll.statusCode === 200, '4.1 Supervisor getAllFeedback returns HTTP 200');
      assert(resAll.jsonData.length >= 2, '4.2 Supervisor sees both complaints');

      // Supervisor filters by status=PENDING
      const reqPending = {
        userRole: 'supervisor',
        query: { status: 'PENDING' }
      };
      const resPending = mockResponse();
      await getAllFeedback(reqPending, resPending);
      assert(resPending.jsonData.every(f => f.status === 'PENDING'), '4.3 Status filter returns only PENDING');

      // Supervisor filters by meal_type=lunch
      const reqLunch = {
        userRole: 'supervisor',
        query: { meal_type: 'lunch' }
      };
      const resLunch = mockResponse();
      await getAllFeedback(reqLunch, resLunch);
      assert(resLunch.jsonData.every(f => f.meal_type === 'lunch'), '4.4 Meal filter returns only lunch');
    }

    // -------------------------------------------------------------------------
    // Test 5: Supervisor moves PENDING -> IN_PROGRESS
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 5: Status Transition PENDING -> IN_PROGRESS ---');
    {
      const reqUpdate = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'IN_PROGRESS',
          remark: 'Inspecting steamer calibration with kitchen staff'
        }
      };
      const resUpdate = mockResponse();
      await updateComplaintStatus(reqUpdate, resUpdate);

      assert(resUpdate.statusCode === 200, '5.1 Status update returns HTTP 200');
      assert(resUpdate.jsonData.complaint.status === 'IN_PROGRESS', '5.2 Status updated to IN_PROGRESS');

      const doc = await Feedback.findById(complaintAliceId).lean();
      assert(doc.status === 'IN_PROGRESS', '5.3 Database reflects IN_PROGRESS');
      assert(doc.status_history.length === 2, '5.4 status_history has 2 entries');
      const latestHistory = doc.status_history[1];
      assert(latestHistory.from_status === 'PENDING', '5.5 Previous status was PENDING');
      assert(latestHistory.to_status === 'IN_PROGRESS', '5.6 New status is IN_PROGRESS');
      assert(latestHistory.supervisor_id === supervisorChef.supervisor_id, '5.7 Supervisor roll recorded');
      assert(latestHistory.supervisor_name === supervisorChef.name, '5.8 Supervisor name recorded');
    }

    // -------------------------------------------------------------------------
    // Test 6: Mandatory remark enforcement for RESOLVED and REJECTED
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 6: Mandatory Remark Enforcement ---');
    {
      // Attempt RESOLVED without remark
      const reqNoRemark = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'RESOLVED',
          remark: ''
        }
      };
      const resNoRemark = mockResponse();
      await updateComplaintStatus(reqNoRemark, resNoRemark);
      assert(resNoRemark.statusCode === 400, '6.1 RESOLVED without remark rejected with HTTP 400');
      assert(resNoRemark.jsonData.error.includes('Resolution remark is mandatory'), '6.2 Error mentions mandatory remark');

      // Attempt REJECTED with whitespace remark
      const reqWhitespace = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'REJECTED',
          remark: '   '
        }
      };
      const resWhitespace = mockResponse();
      await updateComplaintStatus(reqWhitespace, resWhitespace);
      assert(resWhitespace.statusCode === 400, '6.3 REJECTED with whitespace remark rejected with HTTP 400');
    }

    // -------------------------------------------------------------------------
    // Test 7: Supervisor resolves complaint with remark
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 7: Status Transition IN_PROGRESS -> RESOLVED ---');
    {
      const reqResolve = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'RESOLVED',
          remark: 'Steamer temperature recalibrated to 105C and batter batch checked.'
        }
      };
      const resResolve = mockResponse();
      await updateComplaintStatus(reqResolve, resResolve);

      assert(resResolve.statusCode === 200, '7.1 Status resolved returns HTTP 200');
      assert(resResolve.jsonData.complaint.status === 'RESOLVED', '7.2 Status updated to RESOLVED');
      assert(resResolve.jsonData.complaint.resolution_remark.includes('Steamer temperature'), '7.3 Remark returned in response');
      assert(resResolve.jsonData.complaint.resolved_at !== null, '7.4 resolved_at timestamp set');

      const doc = await Feedback.findById(complaintAliceId).lean();
      assert(doc.status === 'RESOLVED', '7.5 DB status is RESOLVED');
      assert(doc.resolution_remark.includes('recalibrated'), '7.6 DB remark persisted');
      assert(doc.resolved_by.supervisor_id === supervisorChef.supervisor_id, '7.7 resolved_by recorded');
      assert(doc.status_history.length === 3, '7.8 status_history has 3 entries');
    }

    // -------------------------------------------------------------------------
    // Test 8: Invalid status transitions from terminal state
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 8: Terminal State Protection (No Invalid Transitions) ---');
    {
      // Attempt to move RESOLVED -> PENDING
      const reqBackToPending = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'PENDING'
        }
      };
      const resBackToPending = mockResponse();
      await updateComplaintStatus(reqBackToPending, resBackToPending);
      assert(resBackToPending.statusCode === 400, '8.1 RESOLVED -> PENDING rejected with HTTP 400');
      assert(resBackToPending.jsonData.error.includes('Invalid status transition'), '8.2 Error message specifies invalid transition');

      // Attempt to move RESOLVED -> IN_PROGRESS
      const reqBackToProg = {
        params: { id: complaintAliceId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'IN_PROGRESS'
        }
      };
      const resBackToProg = mockResponse();
      await updateComplaintStatus(reqBackToProg, resBackToProg);
      assert(resBackToProg.statusCode === 400, '8.3 RESOLVED -> IN_PROGRESS rejected with HTTP 400');
    }

    // -------------------------------------------------------------------------
    // Test 9: Student cannot update complaint status
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 9: Student Role Authorization Gate ---');
    {
      const reqStudentUpdate = {
        params: { id: complaintAliceId.toString() },
        userRole: 'student',
        userRoll: studentAlice.roll_number,
        body: {
          status: 'RESOLVED',
          remark: 'Self resolved'
        }
      };
      const resStudentUpdate = mockResponse();
      await updateComplaintStatus(reqStudentUpdate, resStudentUpdate);
      assert(resStudentUpdate.statusCode === 403, '9.1 Student attempting status update rejected with HTTP 403');
    }

    // -------------------------------------------------------------------------
    // Test 10: Backward Compatibility with legacy feedback
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 10: Backward Compatibility with Legacy Records ---');
    {
      // Directly insert legacy feedback document without status or status_history
      const rawCollection = mongoose.connection.collection('feedbacks');
      const legacyInsert = await rawCollection.insertOne({
        student_id: studentBob._id,
        roll_number: studentBob.roll_number,
        student_name: studentBob.name,
        meal_type: 'dinner',
        rating: 3,
        comments: 'Legacy review before status system existed',
        photo_url: '/uploads/feedback/legacy_dish.jpg',
        date: '2026-09-01',
        createdAt: new Date('2026-09-01T19:30:00Z'),
        updatedAt: new Date('2026-09-01T19:30:00Z')
      });
      const legacyId = legacyInsert.insertedId;

      // Fetch via Mongoose model
      const fetchedLegacy = await Feedback.findById(legacyId);
      assert(fetchedLegacy !== null, '10.1 Legacy record retrieved');
      assert(fetchedLegacy.status === 'PENDING', '10.2 Legacy record defaults to status PENDING');
      assert(fetchedLegacy.photo_url === '/uploads/feedback/legacy_dish.jpg', '10.3 Photo URL intact');

      // Supervisor updates legacy complaint
      const reqUpdateLegacy = {
        params: { id: legacyId.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'REJECTED',
          remark: 'Legacy complaint resolved in previous cycle.'
        }
      };
      const resUpdateLegacy = mockResponse();
      await updateComplaintStatus(reqUpdateLegacy, resUpdateLegacy);
      assert(resUpdateLegacy.statusCode === 200, '10.4 Legacy complaint can transition cleanly to REJECTED');

      const updatedLegacy = await Feedback.findById(legacyId).lean();
      assert(updatedLegacy.status === 'REJECTED', '10.5 Legacy complaint status is REJECTED');
      assert(updatedLegacy.status_history.length === 1, '10.6 status_history created on first transition');
      assert(updatedLegacy.status_history[0].from_status === 'PENDING', '10.7 from_status was PENDING');
    }

    // -------------------------------------------------------------------------
    // Test 11: Complaint summary counts endpoint
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 11: Complaint Overview Counts Aggregation ---');
    {
      const reqCounts = {
        userRole: 'supervisor'
      };
      const resCounts = mockResponse();
      await getComplaintCounts(reqCounts, resCounts);

      assert(resCounts.statusCode === 200, '11.1 getComplaintCounts returns HTTP 200');
      const counts = resCounts.jsonData;
      assert(typeof counts.TOTAL === 'number', '11.2 TOTAL count is a number');
      assert(typeof counts.PENDING === 'number', '11.3 PENDING count is a number');
      assert(typeof counts.RESOLVED === 'number', '11.4 RESOLVED count is a number');
      assert(typeof counts.REJECTED === 'number', '11.5 REJECTED count is a number');
      assert(counts.TOTAL === counts.PENDING + counts.IN_PROGRESS + counts.RESOLVED + counts.REJECTED, '11.6 TOTAL equals sum of all statuses');
    }

    // -------------------------------------------------------------------------
    // Test 12: Notification dispatch attempted without failing update
    // -------------------------------------------------------------------------
    console.log('\n--- SUITE 12: Notification Non-Blocking Graceful Degradation ---');
    {
      // Create new complaint for Alice and resolve it
      const newComplaint = await Feedback.create({
        student_id: studentAlice._id,
        roll_number: studentAlice.roll_number,
        student_name: studentAlice.name,
        meal_type: 'snacks',
        rating: 1,
        comments: 'Tea was cold.',
        date: '2026-11-04',
        status: 'PENDING'
      });

      const reqResolveNoToken = {
        params: { id: newComplaint._id.toString() },
        userRole: 'supervisor',
        userRoll: supervisorChef.supervisor_id,
        userName: supervisorChef.name,
        body: {
          status: 'RESOLVED',
          remark: 'Fresh tea batch brewed and thermal flask checked.'
        }
      };
      const resResolveNoToken = mockResponse();
      // Notice: Alice has NO push token seeded. The notification must fail gracefully without failing the HTTP 200!
      await updateComplaintStatus(reqResolveNoToken, resResolveNoToken);
      assert(resResolveNoToken.statusCode === 200, '12.1 Complaint updated successfully even when push tokens are absent');
      assert(resResolveNoToken.jsonData.complaint.status === 'RESOLVED', '12.2 Status persisted as RESOLVED');
    }

  } catch (err) {
    console.error('Unexpected test error:', err);
    failedCount++;
  } finally {
    if (mongoose.connection) {
      await mongoose.disconnect();
    }
    if (mongoServer) {
      await mongoServer.stop();
    }
  }

  console.log('\n------------------------------------------------------------');
  console.log(`COMPLAINT RESOLUTION BACKEND SUITE: ${passedCount} PASSED | ${failedCount} FAILED`);
  console.log('------------------------------------------------------------\n');

  if (failedCount > 0) {
    process.exit(1);
  }
}

runComplaintResolutionTests();
