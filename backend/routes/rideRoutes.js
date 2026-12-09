const express = require('express');
const router  = express.Router();
const { validId } = require('../middleware/validId');
const {
  bookRide, estimateRide, acceptRide, declineRide, driverArrived, verifyOTP,
  completeRide, cancelRide, submitRating,
  getMyRides, getRideById, activateSOS, getLiveFare,
  addSafePoint, removeSafePoint, requestSafePoint, acknowledgeSafePoint, confirmPayment, liveRide, recordGuardianSms,
  cancelSafePointRequest, respondToDeviation, submitComplaint, getRideComplaints, driverNavigation, driverCurrentTrip,
} = require('../controllers/rideController');
const { protect } = require('../middleware/auth');

router.param('id', validId);           // malformed ids → 404
router.param('pointId', validId);
// Guardian Mode: public live-tracking page/data for one ride (random token is the only access)
router.get('/live/:token', liveRide);

router.use(protect);

router.post('/estimate',          estimateRide);  // routes + fare before booking
router.post('/',                  bookRide);
router.get('/my-rides',           getMyRides);
router.get('/driver/current',     driverCurrentTrip);  // resume an unfinished trip
router.get('/:id',                getRideById);
router.put('/:id/accept',         acceptRide);
router.put('/:id/decline',        declineRide);
router.put('/:id/arrived',        driverArrived);
router.post('/:id/verify-otp',    verifyOTP);
router.put('/:id/complete',       completeRide);
router.put('/:id/cancel',         cancelRide);
router.post('/:id/rate',          submitRating);
router.post('/:id/guardian-sms',  recordGuardianSms);  // SMS her phone sent to guardians
router.put('/:id/payment',        confirmPayment);   // driver confirms cash collected
router.post('/:id/sos',           activateSOS);
router.get('/:id/live-fare',      getLiveFare);   // NEW: real-time fare
router.post('/:id/safe-points',                     addSafePoint);
router.delete('/:id/safe-points/:pointId',          removeSafePoint);
router.post('/:id/safe-points/:pointId/request',    requestSafePoint);
router.put('/:id/safe-point-ack',                   acknowledgeSafePoint);
router.delete('/:id/safe-point-request',              cancelSafePointRequest);
router.post('/:id/route-deviation/response',          respondToDeviation);
router.post('/:id/complaints',                        submitComplaint);
router.get('/:id/complaints',                         getRideComplaints);
router.get('/:id/navigation',                         driverNavigation);

module.exports = router;
