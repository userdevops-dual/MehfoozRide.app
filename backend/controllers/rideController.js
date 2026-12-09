// ─────────────────────────────────────────
//  controllers/rideController.js
//  Handles: Estimate, Book (+pooling, driver matching), Accept/Decline,
//  Arrive, OTP (with fake-ride detection), Complete, Cancel, Rate
//  Fare rules live in config/fare.js; matching/pooling in services/matching.js
// ─────────────────────────────────────────

const Ride     = require("../models/Ride");
const User     = require("../models/User");
const Rating   = require("../models/Rating");
const Complaint = require("../models/Complaint");
const RidePool = require("../models/RidePool");
const config   = require("../config/appConfig");
const { haversine } = require("../utils/routeDeviation");
const geo      = require("../services/geo");
const matching = require("../services/matching");
const routeMonitor = require("../services/routeMonitor");
const emergency = require("../services/emergency");
const { driverVerification } = require("../services/verification");
const realtime = require("../services/realtime");
const rideShare = require("../services/rideShare");
const ratings  = require("../services/ratings");
const { FARE, soloFare, poolEstimateFor, billableDistance, trackDistanceKm, validRideType } = require("../services/fare");
const { fromLngLat, inServiceArea } = require("../utils/geoValidation");

const ACTIVE_STATUSES = ["requested", "accepted", "arrived", "otp_verified", "in_progress"];
const MOODS = ["talkative", "quiet", "introvert"];

// ── Helper: Generate 4-digit OTP (new random code for every ride) ──
const generateOTP = () => Math.floor(1000 + Math.random() * 9000).toString();

// ── Helpers: ride ownership ──────────────
const sameId = (a, b) => !!a && !!b && a.toString() === b.toString();
const isPassenger = (ride, user) => sameId(ride.passenger?._id || ride.passenger, user.id);
const isDriver    = (ride, user) => sameId(ride.driver?._id    || ride.driver,    user.id);
const isParticipant = (ride, user) => isPassenger(ride, user) || isDriver(ride, user);

// fareBreakdown stored on the ride
const breakdown = (f, discount = 0) => ({
  baseFare: f.baseFare, distanceFare: f.distanceFare, timeFare: f.timeFare, discount,
});

// ── Route planning (server-side — distance is never trusted from the client) ──
// Real road routes from the routing service; if it is unreachable, a clearly
// marked straight-line estimate is used so booking still works.
const MIN_TRIP_KM = 0.3;

const planRoutes = async (pickup, dropoff) => {
  try {
    const routes = await geo.routes(pickup, dropoff, { choices: true });
    return { source: "osrm", routes };
  } catch (e) {
    const straightKm = haversine(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng);
    const distanceKm = Math.max(1, Math.round(straightKm * FARE.fallback.roadDistanceFactor * 10) / 10);
    return {
      source: "straight_line",
      warning: "Road routing is unavailable right now — distance and time are approximate.",
      routes: [{
        index: 0, distanceKm, summary: "Approximate (straight line)",
        durationMin: Math.round(distanceKm * FARE.fallback.minutesPerKm),
        coordinates: [[pickup.lat, pickup.lng], [dropoff.lat, dropoff.lng]],
      }],
    };
  }
};

// Validates [lng, lat] pickup/dropoff from the request body
const readTripPoints = (body) => {
  const pickup  = fromLngLat(body.pickupCoordinates);
  const dropoff = fromLngLat(body.dropoffCoordinates);
  if (!pickup || !dropoff) return { error: "Pickup and destination locations are required." };
  if (!inServiceArea(pickup) || !inServiceArea(dropoff)) return { error: "Mehfooz Ride currently operates in Pakistan only." };
  if (haversine(pickup.lat, pickup.lng, dropoff.lat, dropoff.lng) < MIN_TRIP_KM) {
    return { error: "Pickup and destination are too close together." };
  }
  return { pickup, dropoff };
};

// ════════════════════════════════════════
//  @route  POST /api/rides/estimate
//  Real routes (with alternatives) + server-calculated fare for each.
//  poolFare = what the passenger would pay if one similar passenger joins.
// ════════════════════════════════════════
exports.estimateRide = async (req, res) => {
  try {
    const { pickup, dropoff, error } = readTripPoints(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    const type = validRideType(req.body.rideType);
    const plan = await planRoutes(pickup, dropoff);

    res.json({
      success: true,
      source:  plan.source,
      warning: plan.warning,
      routes:  plan.routes.map(r => {
        const f = soloFare(r.distanceKm, r.durationMin, type);
        return {
          ...r,
          fare: { ...breakdown(f), surcharge: f.surcharge, total: f.total, farePerPassenger: f.total },
          poolFare: poolEstimateFor(r.distanceKm, r.durationMin, type),
        };
      }),
    });
  } catch (error) {
    console.error("Estimate error:", error.message);
    res.status(500).json({ success: false, message: "Could not estimate this ride." });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides
//  Books, tries to pool (if the passenger consented) and offers the request
//  to the nearest eligible drivers. The request expires automatically.
// ════════════════════════════════════════
exports.bookRide = async (req, res) => {
  try {
    // Drivers may also ride as passengers, but not while online for ride requests
    if (!["passenger", "driver"].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "Only passengers can book rides" });
    }
    if (req.user.role === "driver" && req.user.isOnline) {
      return res.status(400).json({ success: false, message: "Go offline in driver mode before booking a ride as a passenger." });
    }

    const { pickupAddress, pickupCoordinates, dropoffAddress, dropoffCoordinates,
            moodPreference, isPooled, rideType, routeIndex } = req.body;

    if (!pickupAddress || !dropoffAddress) {
      return res.status(400).json({ success: false, message: "Pickup and dropoff locations are required" });
    }
    if (moodPreference !== undefined && !MOODS.includes(moodPreference)) {
      return res.status(400).json({ success: false, message: "Mood must be talkative, quiet or introvert." });
    }
    const { error } = readTripPoints(req.body);
    if (error) return res.status(400).json({ success: false, message: error });

    // Old unaccepted requests are expired first, so they never block a new booking
    await matching.expireRequests({ passenger: req.user._id });
    const activeRide = await Ride.findOne({ passenger: req.user.id, status: { $in: ACTIVE_STATUSES } });
    if (activeRide) {
      return res.status(400).json({ success: false, message: "You already have an active ride", rideId: activeRide._id });
    }

    // Route chosen by the passenger — recalculated here, never taken from the client
    const { pickup, dropoff } = readTripPoints(req.body);
    const plan  = await planRoutes(pickup, dropoff);
    const route = plan.routes[Number.isInteger(routeIndex) ? routeIndex : 0] || plan.routes[0];
    const type  = validRideType(rideType);
    const fare  = soloFare(route.distanceKm, route.durationMin, type);

    const ride = await Ride.create({
      passenger:       req.user.id,
      pickupLocation:  { address: pickupAddress,  coordinates: pickupCoordinates },
      dropoffLocation: { address: dropoffAddress, coordinates: dropoffCoordinates },
      distanceKm:      route.distanceKm,
      estimatedDurationMinutes: route.durationMin,
      preferredRoute: {
        source:      plan.source,
        index:       route.index,
        distanceKm:  route.distanceKm,
        durationMin: route.durationMin,
        summary:     route.summary,
        optionsCount: plan.routes.length,
        coordinates: route.coordinates.map(([lat, lng]) => [lng, lat]),
      },
      estimatedFare:    fare.total,
      soloFare:         fare.total,
      fareBreakdown:    breakdown(fare),
      farePerPassenger: fare.total,
      rideType:         type,
      moodPreference:   moodPreference || "quiet",
      isPooled:         isPooled === true,
      maxPoolSize:      isPooled === true ? FARE.pool.maxPassengers : 1,
      otp:              generateOTP(),
      status:           "requested",
      requestExpiresAt: new Date(Date.now() + config.matching.requestTimeoutSeconds * 1000),
    });

    // Pool with a compatible consenting passenger (if any), then offer to drivers
    const pooled = await matching.tryPool(ride);
    const lead   = await matching.leadRideOf(await Ride.findById(ride._id));
    const driversNotified = await matching.offerToDrivers(lead._id);

    await rideShare.ensureToken(ride._id);
    const fresh = await Ride.findById(ride._id).select("+otp");
    const passenger = await User.findById(req.user.id).select("guardianContacts");
    const activeGuardians = (passenger.guardianContacts || []).filter(c => c.isActive);

    res.status(201).json({
      success: true,
      message: "Ride booked! Finding your driver...",
      ride: {
        _id:              fresh._id,
        otp:              fresh.otp,   // returned to the passenger only — hidden everywhere else
        estimatedFare:    fresh.estimatedFare,
        soloFare:         fresh.soloFare,
        fareBreakdown:    fresh.fareBreakdown,
        farePerPassenger: fresh.farePerPassenger,
        distanceKm:       fresh.distanceKm,
        estimatedDurationMinutes: fresh.estimatedDurationMinutes,
        preferredRoute:   fresh.preferredRoute,
        pickupLocation:   fresh.pickupLocation,
        dropoffLocation:  fresh.dropoffLocation,
        status:           fresh.status,
        rideType:         fresh.rideType,
        moodPreference:   fresh.moodPreference,
        isPooled:         fresh.isPooled,
        pool:             fresh.pool,
        requestExpiresAt: fresh.requestExpiresAt,
        shareLink:        rideShare.fullLink(fresh.shareToken),   // Guardian Mode link (passenger only)
      },
      pool: pooled ? { passengers: pooled.passengers, yourFare: fresh.farePerPassenger, soloFare: fresh.soloFare } : null,
      driversNotified,
      guardianNotified: activeGuardians.length > 0,
      guardiansCount:   activeGuardians.length,
    });

  } catch (error) {
    console.error("Book ride error:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/accept
//  Verified female drivers only; atomic so two drivers can't both win.
//  Accepting a pooled request assigns every passenger in the pool.
// ════════════════════════════════════════
exports.acceptRide = async (req, res) => {
  try {
    if (req.user.role !== "driver") {
      return res.status(403).json({ success: false, message: "Only drivers can accept rides" });
    }

    const driver = await User.findById(req.user.id);
    if (!driver.isVerified) {
      return res.status(403).json({ success: false, message: "Your account is pending admin approval" });
    }
    if (driver.gender !== "female") {
      return res.status(403).json({ success: false, message: "Only female drivers can accept rides on Mehfooz Ride" });
    }
    const busy = await Ride.exists({ driver: req.user.id, status: { $in: ACTIVE_STATUSES } });
    if (busy) {
      return res.status(400).json({ success: false, message: "Finish your current ride before accepting another" });
    }

    const requested = await Ride.findById(req.params.id);
    const unavailable = () => res.status(409).json({ success: false, message: "This ride is no longer available" });
    if (!requested || requested.status !== "requested" || requested.driver) return unavailable();
    if (requested.requestExpiresAt && requested.requestExpiresAt < new Date()) return unavailable();
    if (requested.declinedBy.some(id => sameId(id, req.user.id))) return unavailable();

    const now = Date.now();
    let rideIds;
    if (requested.pool) {
      // Lock the pool first — only one driver can win this update
      const pool = await RidePool.findOneAndUpdate(
        { _id: requested.pool, status: "open" },
        { status: "locked", driver: req.user.id },
        { new: true }
      );
      if (!pool) return unavailable();
      await Ride.updateMany(
        { _id: { $in: pool.rides }, status: "requested", driver: null },
        { driver: req.user.id, status: "accepted", acceptedAt: now }
      );
      rideIds = pool.rides;
    } else {
      const claimed = await Ride.findOneAndUpdate(
        { _id: requested._id, status: "requested", driver: null },
        { driver: req.user.id, status: "accepted", acceptedAt: now },
        { new: true }
      );
      if (!claimed) return unavailable();
      rideIds = [claimed._id];
    }

    const rides = await Ride.find({ _id: { $in: rideIds }, driver: req.user.id, status: "accepted" })
      .populate("passenger", "name phone guardianContacts")
      .sort({ createdAt: 1 });
    if (!rides.length) return unavailable();

    const verification = driverVerification(driver);
    const driverInfo = {
      _id:          driver._id,
      name:         driver.name,
      phone:        driver.phone,
      rating:       driver.totalRatings ? driver.averageRating : null,
      totalRides:   driver.totalRides,
      verified:     verification.verified,
      verification,                       // which checks passed, and whether this is demo data
      photo:        driver.profilePhoto ? `/api/driver/${driver._id}/photo` : null,   // URL, never the storage key
      vehicle:      `${driver.driverDetails?.vehicleMake || ""} ${driver.driverDetails?.vehicleModel || ""}`.trim(),
      vehicleColor: driver.driverDetails?.vehicleColor,
      licensePlate: driver.driverDetails?.licensePlate,
    };

    // Where the driver is now and how long until she reaches each pickup (real road route)
    const fresh = driver.locationUpdatedAt && Date.now() - driver.locationUpdatedAt.getTime() < 5 * 60 * 1000;
    const driverAt = fresh ? fromLngLat(driver.location.coordinates) : null;
    const etaTo = async (r) => {
      if (!driverAt) return null;
      try {
        const route = (await geo.routes(driverAt, fromLngLat(r.pickupLocation.coordinates)))[0];
        return { distanceKm: route.distanceKm, etaMin: route.durationMin, source: "road" };
      } catch {
        const km = haversine(driverAt.lat, driverAt.lng, r.pickupLocation.coordinates[1], r.pickupLocation.coordinates[0]) * 1.3;
        return { distanceKm: Math.round(km * 10) / 10, etaMin: Math.max(1, Math.round(km * 3)), source: "estimate" };
      }
    };

    for (const r of rides) {
      // The server tells each passenger directly (does not depend on the driver's app)
      realtime.toUser(r.passenger._id, "ride:driver-found", {
        rideId: r._id,
        driver: { ...driverInfo, location: driverAt ? driver.location.coordinates : null },
        toPickup: await etaTo(r),
        pool: rides.length > 1 ? { passengers: rides.length, yourFare: r.farePerPassenger } : null,
      });
      rideShare.notifyGuardians(r._id, "driver_assigned");   // honest delivery status is stored on the ride
      matching.withdrawOffer(r, "accepted_by_other_driver", req.user.id);
    }

    // Driver-facing view: no guardian contacts, no OTPs
    const stops = rides.map(driverStop);

    res.status(200).json({
      success: true,
      message: rides.length > 1 ? `Pool accepted — ${rides.length} passengers. Navigate to the first pickup.` : "Ride accepted! Navigate to pickup location.",
      isPooled: rides.length > 1,
      stops,
      ride: stops[0],
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Driver-facing view of one passenger's ride: no guardian contacts, no OTPs
const driverStop = (r) => ({
      rideId:            r._id,
      passengerName:     r.passenger.name,
      passengerPhone:    r.passenger.phone,
      pickupAddress:     r.pickupLocation.address,
      pickupCoordinates: r.pickupLocation.coordinates,
      dropoffAddress:    r.dropoffLocation.address,
      dropoffCoordinates: r.dropoffLocation.coordinates,
      fare:              r.farePerPassenger || r.estimatedFare,
      distanceKm:        r.distanceKm,
      durationMin:       r.estimatedDurationMinutes,
      moodPreference:    r.moodPreference,
      chosenRoute:       routeMonitor.chosenRouteView(r),   // she chose it; the driver follows it
      status:            r.status,
});

// ════════════════════════════════════════
//  @route  GET /api/rides/driver/current
//  The driver's unfinished trip, so her app can resume it after a restart
// ════════════════════════════════════════
exports.driverCurrentTrip = async (req, res) => {
  try {
    if (req.user.role !== "driver") return res.status(403).json({ success: false, message: "Drivers only" });
    const rides = await Ride.find({ driver: req.user.id, status: { $in: ["accepted", "arrived", "in_progress"] } })
      .populate("passenger", "name phone").sort({ createdAt: 1 });
    const stops = rides.map(driverStop);
    res.json({ success: true, active: stops.length > 0, stops, ride: stops[0] || null });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/decline
//  The request will not be offered to this driver again
// ════════════════════════════════════════
exports.declineRide = async (req, res) => {
  try {
    if (req.user.role !== "driver") return res.status(403).json({ success: false, message: "Only drivers can decline rides" });
    const ride = await Ride.findOneAndUpdate(
      { _id: req.params.id, status: "requested" },
      { $addToSet: { declinedBy: req.user._id } },
      { new: true }
    );
    if (!ride) return res.status(404).json({ success: false, message: "Request not found or no longer open" });
    if (ride.pool) await Ride.updateMany({ pool: ride.pool, status: "requested" }, { $addToSet: { declinedBy: req.user._id } });
    res.json({ success: true, message: "Request declined" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/arrived
// ════════════════════════════════════════
exports.driverArrived = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isDriver(ride, req.user)) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }
    if (ride.status !== "accepted") {
      return res.status(400).json({ success: false, message: `Cannot mark arrival while ride is ${ride.status}` });
    }

    ride.status    = "arrived";
    ride.arrivedAt = Date.now();
    await ride.save();

    // The server tells the passenger directly — her screen must not depend on the driver's app
    realtime.toUser(ride.passenger, "ride:driver-at-pickup", {
      rideId: ride._id, status: "arrived", message: "Your driver has arrived! Please come out 🌸",
    });

    res.status(200).json({ success: true, message: "Arrival marked. Ask passenger for OTP." });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/verify-otp
//  With FAKE RIDE DETECTION (tracks OTP failures)
// ════════════════════════════════════════
exports.verifyOTP = async (req, res) => {
  try {
    const { otp } = req.body;
    const ride = await Ride.findById(req.params.id).select("+otp");

    if (!ride || !isDriver(ride, req.user)) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }
    if (ride.status !== "arrived") {
      return res.status(400).json({ success: false, message: `Cannot verify OTP while ride is ${ride.status}` });
    }

    // ── Fake Ride Detection: Track OTP failures ──────────────────────────
    if (ride.otp !== String(otp || "")) {
      ride.otpFailureCount = (ride.otpFailureCount || 0) + 1;

      await User.findByIdAndUpdate(req.user.id, { $inc: { otpFailures: 1 } });

      if (ride.otpFailureCount >= 3) {
        // 3+ failures = auto-cancel, flag as possible fake ride
        ride.status            = "cancelled";
        ride.fakeRideSuspected = true;
        ride.cancelReason = `Ride cancelled: OTP verification failed ${ride.otpFailureCount} times — possible fake/unsafe ride`;
        ride.cancelledAt  = Date.now();
        await ride.save();
        await matching.leavePool(ride);

        await User.findByIdAndUpdate(req.user.id, { otpFailureFlagged: true });

        realtime.toUser(ride.passenger, "ride:fake-ride-alert", {
          rideId: ride._id, failureCount: ride.otpFailureCount,
          message: "🚨 Ride cancelled: the driver entered a wrong OTP 3 times. The incident was reported to the safety team.",
        });
        realtime.toAdmins("admin:fake-ride-alert", { rideId: ride._id, failureCount: ride.otpFailureCount, timestamp: new Date() });

        return res.status(400).json({
          success: false,
          message: `⚠️ Ride CANCELLED after ${ride.otpFailureCount} wrong OTP attempts. This incident has been reported to safety team.`,
          failureCount: ride.otpFailureCount,
          rideCancelled: true,
          incidentReported: true,
        });
      }
      await ride.save();

      if (ride.otpFailureCount >= 2) {
        realtime.toUser(ride.passenger, "ride:otp-warning", {
          rideId: ride._id, failureCount: ride.otpFailureCount,
          message: `⚠️ Your driver has entered a wrong OTP ${ride.otpFailureCount} times. If you feel unsafe, use SOS.`,
        });
      }

      const warningMessage = ride.otpFailureCount === 2
        ? `⚠️ 2nd wrong OTP. ONE more failure will cancel this ride and alert the safety team.`
        : `Wrong OTP (attempt ${ride.otpFailureCount}/3). Please verify the code with the passenger.`;

      return res.status(400).json({
        success: false,
        message: warningMessage,
        failureCount: ride.otpFailureCount,
        remainingAttempts: 3 - ride.otpFailureCount,
      });
    }

    // ── OTP Correct — Start Ride ──────────────────────────────────────────
    ride.otpVerified     = true;
    ride.status          = "in_progress";
    ride.startedAt       = Date.now();
    await ride.save();

    // ── Auto-notify guardians ride has officially started ──────────────────
    const fullRide = await Ride.findById(ride._id)
      .populate("passenger", "name phone guardianContacts")
      .populate("driver", "name phone driverDetails");

    const activeGuardians = (fullRide.passenger.guardianContacts || []).filter(c => c.isActive);

    // Passenger's app switches to live tracking as soon as this arrives
    const passengerRoom = fullRide.passenger._id;
    realtime.toUser(passengerRoom, "ride:started", {
      rideId: ride._id, status: "in_progress", startTime: ride.startedAt,
      message: "Your ride has started! Enjoy the journey 🚗",
    });
    rideShare.notifyGuardians(ride._id, "ride_started").then(results => {
      if (!results?.length) return;
      const sent = results.filter(c => c.status === "sent").length;
      realtime.toUser(passengerRoom, "guardian:notified", {
        event: "ride_started",
        message: sent
          ? `🛡️ ${sent} guardian(s) were sent your live trip link.`
          : `🛡️ Demo mode: the guardian message was logged, not sent. Tap "Share trip" to send your live link yourself.`,
      });
    }).catch(() => {});

    res.status(200).json({
      success: true,
      message: "OTP verified! Ride has started. Drive safely 🌸",
      ride: { _id: ride._id, status: ride.status, startedAt: ride.startedAt },
      guardianNotified: activeGuardians.length > 0,
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/complete
//  Final fare from the actual trip: GPS distance (when the recorded track is
//  complete enough, otherwise the planned route) + actual duration.
//  Pooled passengers keep the pool discount ratio agreed when the pool formed.
// ════════════════════════════════════════
// Payable → platform commission + driver earning (config/fare.js commissionRate)
const settle = (payable) => {
  const commission = Math.round(payable * FARE.commissionRate);
  return { payable, commissionRate: FARE.commissionRate, commission, driverEarning: payable - commission, method: "cash", status: "due" };
};

exports.completeRide = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isDriver(ride, req.user)) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }
    if (ride.status !== "in_progress") {
      return res.status(400).json({ success: false, message: "Ride is not in progress" });
    }

    const durationMinutes = ride.startedAt
      ? Math.max(1, Math.round((Date.now() - ride.startedAt.getTime()) / 60000))
      : 0;
    const billed = billableDistance(ride.distanceKm, ride.routeCoordinates);
    const finalSolo = soloFare(billed.distanceKm, durationMinutes, ride.rideType);

    // Pool: same share ratio as agreed (share / solo at booking)
    let payable = finalSolo.total;
    let discount = 0;
    if (ride.pool && ride.soloFare > 0 && ride.farePerPassenger < ride.soloFare) {
      const ratio = ride.farePerPassenger / ride.soloFare;
      payable  = Math.round(Math.min(finalSolo.total, Math.max(FARE.pool.minimumShare, finalSolo.total * ratio)));
      discount = finalSolo.total - payable;
    }

    // Guarded update so a repeated "complete" request can't apply twice
    const done = await Ride.findOneAndUpdate(
      { _id: ride._id, status: "in_progress" },
      {
        status: "completed", completedAt: Date.now(),
        durationMinutes,
        billedDistanceKm: billed.distanceKm,
        distanceSource:   billed.source,
        actualFare:       payable,
        farePerPassenger: payable,
        fareBreakdown:    breakdown(finalSolo, discount),
        settlement:       settle(payable),
      },
      { new: true }
    );
    if (!done) return res.status(400).json({ success: false, message: "Ride is not in progress" });

    // Close a deviation episode still open at drop-off
    routeMonitor.forget(done._id);
    if (done.routeDeviationActive) {
      await Ride.updateOne({ _id: done._id },
        { $set: { routeDeviationActive: false, "routeDeviations.$[open].endedAt": new Date() } },
        { arrayFilters: [{ "open.endedAt": { $exists: false } }] });
    }

    await User.findByIdAndUpdate(req.user.id, { $inc: { totalRides: 1 } });
    await User.findByIdAndUpdate(ride.passenger, { $inc: { totalRides: 1 } });

    // Close the pool when nobody is left riding
    if (ride.pool) {
      const stillActive = await Ride.exists({ pool: ride.pool, status: { $in: ACTIVE_STATUSES } });
      if (!stillActive) await RidePool.updateOne({ _id: ride.pool }, { status: "closed" });
    }

    // ── Notify guardians ride is complete ──
    const fullRide = await Ride.findById(ride._id).populate("passenger", "name phone guardianContacts");
    const activeGuardians = (fullRide.passenger.guardianContacts || []).filter(c => c.isActive);
    rideShare.notifyGuardians(done._id, "ride_completed");

    const drv = await User.findById(ride.driver).select("name driverDetails.vehicleMake driverDetails.vehicleModel driverDetails.vehicleColor driverDetails.licensePlate");
    realtime.toUser(ride.passenger, "ride:finished", {
      rideId: done._id, status: "completed",
      fare: done.actualFare, farePerPassenger: done.farePerPassenger, fareBreakdown: done.fareBreakdown,
      durationMinutes, distanceKm: billed.distanceKm, distanceSource: billed.source,
      pickup: done.pickupLocation?.address, dropoff: done.dropoffLocation?.address,
      completedAt: done.completedAt, settlement: done.settlement,
      driver: drv ? { name: drv.name, ...drv.driverDetails?.toObject?.() } : null,
      message: "You have arrived safely! 🌸 Please rate your driver.",
    });

    res.status(200).json({
      success: true,
      message: "Ride completed successfully! 🌸",
      ride: {
        _id:              done._id,
        actualFare:       done.actualFare,
        farePerPassenger: done.farePerPassenger,
        fareBreakdown:    done.fareBreakdown,
        durationMinutes,
        distanceKm:       billed.distanceKm,
        distanceSource:   billed.source,
        plannedDistanceKm: ride.distanceKm,
        isPooled:         !!ride.pool,
        status:           done.status,
        settlement:       done.settlement,
      },
      guardianNotified: activeGuardians.length > 0,
    });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/cancel
//  Passenger or assigned driver, before the ride has started
// ════════════════════════════════════════
exports.cancelRide = async (req, res) => {
  try {
    const { reason } = req.body;
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isParticipant(ride, req.user)) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }
    if (!["requested", "accepted", "arrived"].includes(ride.status)) {
      return res.status(400).json({ success: false, message: `Cannot cancel a ride that is ${ride.status}` });
    }
    const byDriver = isDriver(ride, req.user);
    const wasRequested = ride.status === "requested";
    ride.status       = "cancelled";
    ride.cancelReason = `${byDriver ? "Driver" : "Passenger"}: ${reason || "No reason given"}`;
    ride.cancelledBy  = req.user.id;
    ride.cancelledAt  = Date.now();
    await ride.save();

    if (wasRequested) matching.withdrawOffer(ride, "cancelled");
    await matching.leavePool(ride);
    // Let the other side know
    if (byDriver) realtime.toUser(ride.passenger, "ride:cancelled", { rideId: ride._id, by: "driver", message: "Your driver cancelled this ride. You have not been charged." });
    else if (ride.driver) realtime.toUser(ride.driver, "ride:cancelled", { rideId: ride._id, by: "passenger", message: "The passenger cancelled this ride." });

    res.status(200).json({ success: true, message: "Ride cancelled" });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/rate
// ════════════════════════════════════════
const CATEGORY_KEYS = ["safety", "professionalism", "cleanliness", "punctuality", "respectful"];
const isStar = (n) => Number.isInteger(n) && n >= 1 && n <= 5;

exports.submitRating = async (req, res) => {
  try {
    const { stars, categoryRatings, comment, tags, hasComplaint, complaintType, complaintDetails } = req.body;
    if (!isStar(stars)) {
      return res.status(400).json({ success: false, message: "Stars must be a whole number from 1 to 5" });
    }
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (ride.status !== "completed") return res.status(400).json({ success: false, message: "Ride must be completed before rating" });
    if (ride.rating) return res.status(400).json({ success: false, message: "You have already rated this ride" });

    const categories = {};
    CATEGORY_KEYS.forEach(k => { if (isStar(categoryRatings?.[k])) categories[k] = categoryRatings[k]; });
    const cleanTags = [...new Set((Array.isArray(tags) ? tags : []).filter(x => ratings.ALL_TAGS.includes(x)))];
    const complaint = hasComplaint === true;
    const COMPLAINT_TYPES = Rating.schema.path("complaintType").enumValues;
    if (complaint && !COMPLAINT_TYPES.includes(complaintType)) {
      return res.status(400).json({ success: false, message: "Choose what the complaint is about" });
    }

    const rating = new Rating({
      ride: ride._id, ratedBy: req.user.id, ratedUser: ride.driver,
      stars, categoryRatings: categories, tags: cleanTags,
      comment: String(comment || "").slice(0, 500),
      hasComplaint: complaint,
      complaintType: complaint ? complaintType : "",
      complaintDetails: complaint ? String(complaintDetails || "").slice(0, 1000) : "",
    });
    // Claim the ride first — two quick taps can't create two ratings
    const claimed = await Ride.findOneAndUpdate({ _id: ride._id, rating: null }, { rating: rating._id });
    if (!claimed) return res.status(400).json({ success: false, message: "You have already rated this ride" });
    try { await rating.save(); }
    catch (e) { await Ride.updateOne({ _id: ride._id }, { rating: null }); throw e; }

    // Driver's rating is recalculated from every stored rating
    const summary = await ratings.recalcDriverRating(ride.driver);
    if (summary.averageRating < 2 && summary.totalRatings >= 5) {
      await User.updateOne({ _id: ride.driver }, { isSuspended: true, suspendReason: "Average rating dropped below 2.0 — under admin review" });
    }
    if (complaint) {
      realtime.toAdmins("admin:complaint", { rideId: ride._id, ratingId: rating._id, complaintType, stars });
    }

    res.status(201).json({
      success: true,
      message: "Thank you for your feedback 🌸",
      rating: { _id: rating._id, stars, tags: cleanTags, categoryRatings: categories, hasComplaint: complaint, comment: rating.comment },
      driverRating: { average: summary.averageRating, count: summary.totalRatings },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  PUT /api/rides/:id/payment      (driver)  { status: "collected" | "disputed", note? }
//  Cash settlement: the driver confirms she received the payable amount.
// ════════════════════════════════════════
exports.confirmPayment = async (req, res) => {
  try {
    const { status, note } = req.body || {};
    if (!["collected", "disputed"].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be 'collected' or 'disputed'" });
    }
    const ride = await Ride.findOneAndUpdate(
      { _id: req.params.id, driver: req.user.id, status: "completed", "settlement.status": "due" },
      { "settlement.status": status, "settlement.collectedAt": status === "collected" ? new Date() : undefined,
        "settlement.disputeNote": status === "disputed" ? String(note || "").slice(0, 300) : undefined },
      { new: true }
    );
    if (!ride) return res.status(400).json({ success: false, message: "No payment due on this ride" });
    realtime.toUser(ride.passenger, "ride:payment-updated", { rideId: ride._id, status });
    if (status === "disputed") realtime.toAdmins("admin:payment-dispute", { rideId: ride._id, note });
    res.json({ success: true, settlement: ride.settlement });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
// ════════════════════════════════════════
//  @route  GET /api/rides/my-rides
// ════════════════════════════════════════
// One history row — only what each side should see
const historyRow = (r, asDriver) => ({
  _id: r._id,
  date: r.completedAt || r.cancelledAt || r.createdAt,
  status: r.status,
  pickup: r.pickupLocation?.address,
  dropoff: r.dropoffLocation?.address,
  distanceKm: r.billedDistanceKm || r.distanceKm,
  distanceSource: r.distanceSource,
  durationMinutes: r.durationMinutes || null,
  fare: r.status === "completed" ? r.farePerPassenger : null,
  estimatedFare: r.estimatedFare || r.farePerPassenger,
  isPooled: !!r.pool,
  rideType: r.rideType,
  cancelReason: r.status === "cancelled" ? r.cancelReason : undefined,
  routeDeviated: !!r.routeDeviated,
  sosActivated: !!r.sosActivated,
  rating: r.rating ? { stars: r.rating.stars, tags: r.rating.tags, comment: asDriver ? undefined : r.rating.comment } : null,
  settlement: r.settlement?.payable != null
    ? (asDriver ? r.settlement : { payable: r.settlement.payable, method: r.settlement.method, status: r.settlement.status })
    : null,
  driver: !asDriver && r.driver ? {
    name: r.driver.name,
    vehicle: `${r.driver.driverDetails?.vehicleMake || ""} ${r.driver.driverDetails?.vehicleModel || ""}`.trim(),
    vehicleColor: r.driver.driverDetails?.vehicleColor || "",
    licensePlate: r.driver.driverDetails?.licensePlate || "",
  } : undefined,
  passenger: asDriver && r.passenger ? { name: r.passenger.name } : undefined,
});

// ════════════════════════════════════════
//  @route  GET /api/rides/my-rides?status=completed|cancelled|active&page=1&limit=20&as=passenger
// ════════════════════════════════════════
exports.getMyRides = async (req, res) => {
  try {
    // ?as=passenger lets a driver see the rides she took as a passenger
    const asDriver = req.user.role === "driver" && req.query.as !== "passenger";
    const query = asDriver ? { driver: req.user.id } : { passenger: req.user.id };
    const status = String(req.query.status || "");
    if (status === "completed" || status === "cancelled") query.status = status;
    else if (status === "active") query.status = { $in: ACTIVE_STATUSES };
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const [rides, total] = await Promise.all([
      Ride.find(query)
        .select("-routeCoordinates -preferredRoute.coordinates -routeDeviations -safePoints")
        .populate("driver", "name driverDetails.vehicleMake driverDetails.vehicleModel driverDetails.vehicleColor driverDetails.licensePlate")
        .populate("passenger", "name")
        .populate("rating", "stars tags comment")
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit).limit(limit),
      Ride.countDocuments(query),
    ]);
    res.status(200).json({
      success: true, page, limit, total, pages: Math.ceil(total / limit),
      count: rides.length,
      rides: rides.map(r => historyRow(r, asDriver)),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
// ════════════════════════════════════════
//  @route  GET /api/rides/:id
//  Participants and admins only. OTP and guardian contacts are included for
//  the passenger herself (and admins) only — never for the driver.
// ════════════════════════════════════════
// Status lifecycle in the terms of the requirements, with the time each step happened
const lifecycleOf = (ride) => {
  const steps = [
    ["REQUESTED",        ride.requestedAt],
    ["DRIVER_ASSIGNED",  ride.acceptedAt],
    ["DRIVER_AT_PICKUP", ride.arrivedAt],
    ["OTP_VERIFIED",     ride.otpVerified ? ride.startedAt : null],
    ["RIDE_IN_PROGRESS", ride.startedAt],
    ["RIDE_COMPLETED",   ride.completedAt],
  ].map(([step, at]) => ({ step, at: at || null, done: !!at }));
  const current = ride.status === "cancelled" ? "CANCELLED" : ([...steps].reverse().find(s => s.done)?.step || "REQUESTED");
  return { current, steps };
};

exports.getRideById = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id)
      .populate("driver",    "name phone averageRating totalRatings totalRides profilePhoto isVerified cnicVerified driverDetails cnicImages.uploadedAt")
      .populate("passenger", "name phone guardianContacts")
      .populate("rating")
      .select("+otp");
    if (!ride || (!isParticipant(ride, req.user) && req.user.role !== "admin")) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    const out = ride.toObject();
    const passengerSelf = isPassenger(ride, req.user);
    if (!passengerSelf) delete out.otp;
    // Guardian Mode link and guardian delivery log: the passenger (and admins) only
    if (passengerSelf && ride.shareToken) out.shareLink = rideShare.fullLink(ride.shareToken);
    delete out.shareToken;
    if (!passengerSelf && req.user.role !== "admin") delete out.guardianNotifications;
    if (!passengerSelf && req.user.role !== "admin" && out.passenger) delete out.passenger.guardianContacts;
    if (ride.driver) out.driverVerification = driverVerification(ride.driver);
    if (out.driver) { out.driver.photo = out.driver.profilePhoto ? `/api/driver/${out.driver._id}/photo` : null; delete out.driver.profilePhoto; delete out.driver.cnicImages; }
    out.lifecycle = lifecycleOf(ride);
    out.plannedRoute = routeMonitor.plannedLine(ride);   // [[lng, lat], ...] for the map
    out.routeLabel = routeMonitor.routeLabel(ride);      // "Route 2 of 3 via …"
    if (out.driver?.driverDetails && req.user.role !== "admin") {
      // document keys, CNIC and licence numbers are for admins only
      for (const k of ["cnicPhoto", "licensePhoto", "registrationPhoto", "cnicNumber", "licenseNumber", "backgroundNotes"]) delete out.driver.driverDetails[k];
    }
    res.status(200).json({ success: true, ride: out });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/sos
// ════════════════════════════════════════
exports.activateSOS = async (req, res) => {
  try {
    // Same workflow as POST /api/emergency
    const { session, created } = await emergency.start({
      userId: req.user.id, rideId: req.params.id, coordinates: req.body?.coordinates, accuracy: req.body?.accuracy,
    });
    res.status(created ? 201 : 200).json({ success: true, created, session: emergency.view(session) });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
};
// ════════════════════════════════════════
//  @route  GET /api/rides/:id/live-fare
//  Running fare from the GPS track so far + elapsed time (same rules as the final fare)
// ════════════════════════════════════════
exports.getLiveFare = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isParticipant(ride, req.user)) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }

    const durationMinutes = ride.startedAt
      ? Math.round((Date.now() - ride.startedAt.getTime()) / 60000)
      : 0;
    const travelledKm = trackDistanceKm(ride.routeCoordinates);
    const f = soloFare(travelledKm, durationMinutes, ride.rideType);
    const ratio = ride.pool && ride.soloFare > 0 ? ride.farePerPassenger / ride.soloFare : 1;

    res.status(200).json({
      success: true,
      liveFare: Math.round(f.total * ratio),
      soloFare: f.total,
      travelledKm,
      durationMinutes,
      fareBreakdown: breakdown(f),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  SAFE POINTS — real map locations the passenger marks for this trip
//  POST   /api/rides/:id/safe-points                    { name, type, address, coordinates:[lng,lat], source }
//  DELETE /api/rides/:id/safe-points/:pointId
//  POST   /api/rides/:id/safe-points/:pointId/request   "take me there" → driver gets the point + route
//  PUT    /api/rides/:id/safe-point-ack                 driver acknowledges the request
// ════════════════════════════════════════
const SAFE_POINT_STATUSES = ["requested", "accepted", "arrived", "in_progress"];
const SAFE_TYPES = ["police", "hospital", "public", "other"];

const safePointView = (p) => ({
  _id: p._id, name: p.name, type: p.type, address: p.address, source: p.source, addedAt: p.addedAt,
  coordinates: p.coordinates,
});

exports.addSafePoint = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (!SAFE_POINT_STATUSES.includes(ride.status)) return res.status(400).json({ success: false, message: "Safe points can only be marked on an active ride" });
    const { name, type, address, coordinates, source } = req.body || {};
    const c = Array.isArray(coordinates) ? coordinates.map(Number) : null;
    if (!c || c.length !== 2 || !c.every(Number.isFinite) || !inServiceArea(fromLngLat(c))) {
      return res.status(400).json({ success: false, message: "A valid map location [lng, lat] in Pakistan is required" });
    }
    const label = String(name || "").trim().slice(0, 120);
    if (!label) return res.status(400).json({ success: false, message: "Give the safe point a name" });
    if (ride.safePoints.length >= config.safePlaces.maxPerRide) {
      return res.status(400).json({ success: false, message: `You can mark up to ${config.safePlaces.maxPerRide} safe points per ride` });
    }
    ride.safePoints.push({
      name: label,
      type: SAFE_TYPES.includes(type) ? type : "other",
      address: String(address || "").slice(0, 300),
      coordinates: c,
      source: ["osm", "search", "map"].includes(source) ? source : "map",
    });
    await ride.save();
    const points = ride.safePoints.map(safePointView);
    if (ride.driver) realtime.toUser(ride.driver, "ride:safe-points-updated", { rideId: ride._id, safePoints: points });
    res.status(201).json({ success: true, safePoints: points });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.removeSafePoint = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    const before = ride.safePoints.length;
    ride.safePoints = ride.safePoints.filter(p => String(p._id) !== String(req.params.pointId));
    if (ride.safePoints.length === before) return res.status(404).json({ success: false, message: "Safe point not found" });
    if (String(ride.safePointRequest?.pointId) === String(req.params.pointId)) ride.safePointRequest = undefined;
    await ride.save();
    const points = ride.safePoints.map(safePointView);
    if (ride.driver) realtime.toUser(ride.driver, "ride:safe-points-updated", { rideId: ride._id, safePoints: points });
    res.json({ success: true, safePoints: points });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.requestSafePoint = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id).populate("passenger", "name");
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (!ride.driver || !["accepted", "arrived", "in_progress"].includes(ride.status)) {
      return res.status(400).json({ success: false, message: "There is no driver on this ride yet" });
    }
    const point = ride.safePoints.id(req.params.pointId);
    if (!point) return res.status(404).json({ success: false, message: "Safe point not found" });

    ride.safePointRequest = { pointId: point._id, requestedAt: new Date() };
    await ride.save();

    // Navigation: road route from the driver's last GPS position to the safe point
    const driver = await User.findById(ride.driver).select("location locationUpdatedAt");
    let route = null;
    const from = driver?.locationUpdatedAt ? fromLngLat(driver.location.coordinates) : null;
    if (from) {
      try {
        const r = (await geo.routes(from, fromLngLat(point.coordinates)))[0];
        route = { distanceKm: r.distanceKm, durationMin: r.durationMin, coordinates: r.coordinates, source: "osrm" };
      } catch (e) {
        const km = haversine(from.lat, from.lng, point.coordinates[1], point.coordinates[0]);
        route = { distanceKm: Math.round(km * 10) / 10, durationMin: null, coordinates: null, source: "straight_line" };
      }
    }
    const payload = { rideId: ride._id, passengerName: ride.passenger.name, point: safePointView(point), route, requestedAt: ride.safePointRequest.requestedAt };
    realtime.toUser(ride.driver, "ride:safe-point-requested", payload);
    realtime.toAdmins("admin:safe-point-requested", payload);
    res.json({ success: true, ...payload });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// The driver confirms she is taking the passenger to the requested safe point.
// This is the confirmed step that changes the ride's destination: the original
// drop-off is kept, the change is recorded, the planned route (used for route
// monitoring and ETA) is recalculated from the driver's position and the
// estimated fare is updated. The final fare still comes from the actual trip.
exports.acknowledgeSafePoint = async (req, res) => {
  try {
    const ride = await Ride.findOne({ _id: req.params.id, driver: req.user.id, "safePointRequest.pointId": { $exists: true } });
    if (!ride) return res.status(404).json({ success: false, message: "No safe-point request on this ride" });
    if (ride.safePointRequest.acknowledgedAt) return res.json({ success: true, alreadyAcknowledged: true });
    const point = ride.safePoints.id(ride.safePointRequest.pointId);
    if (!point) return res.status(404).json({ success: false, message: "Safe point not found" });
    const now = new Date();
    ride.safePointRequest.acknowledgedAt = now;

    let change = null;
    if (["accepted", "arrived", "in_progress"].includes(ride.status)) {
      const to = fromLngLat(point.coordinates);
      const driver = await User.findById(ride.driver).select("location locationUpdatedAt");
      const fresh = driver?.locationUpdatedAt && Date.now() - driver.locationUpdatedAt.getTime() < 5 * 60 * 1000;
      // Before pickup the trip still starts at the pickup; on the trip it continues from the car
      const from = ride.status === "in_progress" && fresh ? fromLngLat(driver.location.coordinates) : fromLngLat(ride.pickupLocation.coordinates);
      const planned = await planRoutes(from, to);
      const r = planned.routes[0];
      const travelledKm = ride.status === "in_progress" ? trackDistanceKm(ride.routeCoordinates) : 0;
      const elapsedMin = ride.startedAt ? (Date.now() - ride.startedAt.getTime()) / 60000 : 0;
      const newKm = Math.round((travelledKm + r.distanceKm) * 10) / 10;
      const newMin = Math.round(elapsedMin + r.durationMin);
      const newFare = soloFare(newKm, newMin, ride.rideType).total;

      if (!ride.originalDropoffLocation?.coordinates?.length) {
        ride.originalDropoffLocation = { address: ride.dropoffLocation.address, coordinates: ride.dropoffLocation.coordinates };
      }
      change = {
        reason: "safe_drop_off",
        from: { address: ride.dropoffLocation.address, coordinates: ride.dropoffLocation.coordinates },
        to:   { address: point.address ? `${point.name}, ${point.address}` : point.name, coordinates: point.coordinates },
        requestedAt: ride.safePointRequest.requestedAt, confirmedAt: now,
        oldEstimatedFare: ride.farePerPassenger || ride.estimatedFare, newEstimatedFare: newFare, newRouteKm: r.distanceKm,
      };
      ride.destinationChanges.push(change);
      ride.dropoffLocation = { address: change.to.address, coordinates: point.coordinates };
      ride.preferredRoute = {
        source: planned.source, index: 0, distanceKm: r.distanceKm, durationMin: r.durationMin,
        summary: `Safe drop-off: ${point.name}`,
        coordinates: r.coordinates.map(([lat, lng]) => [lng, lat]),
      };
      ride.distanceKm = newKm;
      ride.estimatedDurationMinutes = newMin;
      ride.estimatedFare = newFare;
      if (!ride.pool) ride.farePerPassenger = newFare;
      // A new planned route: any open deviation episode ends here
      if (ride.routeDeviationActive) {
        ride.routeDeviationActive = false;
        const open = ride.routeDeviations.find(d => !d.endedAt);
        if (open) open.endedAt = now;
      }
      routeMonitor.forget(ride._id);
    }
    await ride.save();

    const payload = {
      rideId: ride._id, point: safePointView(point),
      destinationChanged: !!change,
      dropoffLocation: ride.dropoffLocation,
      plannedRoute: routeMonitor.plannedLine(ride),
      estimatedFare: change?.newEstimatedFare,
      previousEstimatedFare: change?.oldEstimatedFare,
    };
    realtime.toUser(ride.passenger, "ride:safe-point-acknowledged", payload);
    realtime.toUser(ride.driver, "ride:destination-changed", payload);
    res.json({ success: true, ...payload });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Passenger withdraws a safe drop-off request the driver has not confirmed yet
exports.cancelSafePointRequest = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (!ride.safePointRequest?.pointId) return res.status(400).json({ success: false, message: "There is no safe drop-off request to cancel" });
    if (ride.safePointRequest.acknowledgedAt) {
      return res.status(400).json({ success: false, message: "Your driver already confirmed this drop-off. Ask her to change it, or use SOS if you feel unsafe." });
    }
    ride.safePointRequest = undefined;
    await ride.save();
    if (ride.driver) realtime.toUser(ride.driver, "ride:safe-point-request-cancelled", { rideId: ride._id });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/route-deviation/response   (passenger)
//  { response: "trust" | "review" | "report" | "sos", details? }
//  Recorded against the latest deviation episode. Never pauses monitoring:
//  the next time the car leaves the planned route she is alerted again.
// ════════════════════════════════════════
const DEVIATION_RESPONSES = ["trust", "review", "report", "sos", "follow_route", "safe_drop"];
exports.respondToDeviation = async (req, res) => {
  try {
    const { response, details } = req.body || {};
    if (!DEVIATION_RESPONSES.includes(response)) return res.status(400).json({ success: false, message: "Unknown response" });
    const ride = await Ride.findById(req.params.id).populate("driver", "location locationUpdatedAt");
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    const episode = ride.routeDeviations[ride.routeDeviations.length - 1];
    if (!episode) return res.status(400).json({ success: false, message: "No route deviation was recorded on this ride" });

    const location = ride.driver?.location?.coordinates?.length === 2 ? ride.driver.location.coordinates : undefined;
    episode.responses.push({ response, at: new Date(), location });
    await ride.save();

    // "Follow my route": the driver is told at once, with the route drawn on her map
    if (response === "follow_route") {
      realtime.toUser(ride.driver._id, "ride:follow-route-request", {
        rideId: ride._id, routeLabel: routeMonitor.routeLabel(ride), chosenRoute: routeMonitor.chosenRouteView(ride),
        message: `The passenger asks you to follow her chosen route: ${routeMonitor.routeLabel(ride)}.`,
      });
    }

    let complaint = null;
    if (response === "report") {
      complaint = await Complaint.create({
        ride: ride._id, passenger: ride.passenger, driver: ride.driver._id,
        category: "route_deviation", source: "route_deviation_report", location,
        description: String(details || "").trim().slice(0, 1500)
          || `Passenger reported the route as suspicious. Car was about ${episode.maxOffRouteM} m off the planned route (deviation started ${episode.startedAt?.toISOString()}).`,
        rideStatusAtSubmission: ride.status,
      });
      realtime.toAdmins("admin:complaint", { rideId: ride._id, complaintId: complaint._id, category: "route_deviation", source: "route_deviation_report" });
    }
    res.json({ success: true, response, complaintId: complaint?._id || null, monitoring: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/complaints   (passenger)  { category, description, feedback? }
//  @route  GET  /api/rides/:id/complaints   (passenger)  her complaints for this ride
//  Independent of rating — works during or after a ride that had a driver.
// ════════════════════════════════════════
exports.submitComplaint = async (req, res) => {
  try {
    const { category, description, feedback } = req.body || {};
    if (!Complaint.CATEGORIES.includes(category)) return res.status(400).json({ success: false, message: "Choose what the complaint is about" });
    const text = String(description || "").trim();
    if (text.length < 10) return res.status(400).json({ success: false, message: "Please describe what happened (at least 10 characters)" });
    const ride = await Ride.findById(req.params.id);
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (!ride.driver) return res.status(400).json({ success: false, message: "No driver was assigned to this ride" });
    const recent = await Complaint.countDocuments({ ride: ride._id, passenger: req.user.id, source: "passenger" });
    if (recent >= 5) return res.status(429).json({ success: false, message: "You have already sent several complaints for this ride. The safety team will contact you." });

    const complaint = await Complaint.create({
      ride: ride._id, passenger: req.user.id, driver: ride.driver, category,
      description: text.slice(0, 1500), feedback: String(feedback || "").trim().slice(0, 1000),
      rideStatusAtSubmission: ride.status,
    });
    realtime.toAdmins("admin:complaint", { rideId: ride._id, complaintId: complaint._id, category, source: "passenger" });
    res.status(201).json({
      success: true, message: "Your complaint was submitted. The safety team will review it.",
      complaint: { _id: complaint._id, category, status: complaint.status, createdAt: complaint.createdAt },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getRideComplaints = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id).select("passenger");
    if (!ride || !isPassenger(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    const complaints = await Complaint.find({ ride: ride._id, passenger: req.user.id })
      .select("category description feedback status source createdAt").sort({ createdAt: -1 }).lean();
    res.json({ success: true, complaints });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ════════════════════════════════════════
//  @route  GET /api/rides/:id/navigation   (driver)  ?lat=&lng= (optional, her current GPS)
//  Road route + turn-by-turn steps from the driver to the pickup (before the
//  trip) or to the destination (on the trip).
// ════════════════════════════════════════
exports.driverNavigation = async (req, res) => {
  try {
    const ride = await Ride.findById(req.params.id).select("driver status pickupLocation dropoffLocation preferredRoute");
    if (!ride || !isDriver(ride, req.user)) return res.status(404).json({ success: false, message: "Ride not found" });
    if (!["accepted", "arrived", "in_progress"].includes(ride.status)) {
      return res.status(400).json({ success: false, message: `No navigation while the ride is ${ride.status}` });
    }
    const chosen = { routeLabel: routeMonitor.routeLabel(ride), chosenRoute: routeMonitor.chosenRouteView(ride) };
    let from = null;
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && inServiceArea({ lat, lng })) from = { lat, lng };
    if (!from) {
      const me = await User.findById(req.user.id).select("location locationUpdatedAt");
      if (me?.locationUpdatedAt && Date.now() - me.locationUpdatedAt.getTime() < 5 * 60 * 1000) from = fromLngLat(me.location.coordinates);
    }
    const target = ride.status === "in_progress" ? "dropoff" : "pickup";
    const dest = target === "pickup" ? ride.pickupLocation : ride.dropoffLocation;
    if (!from) {
      // Without the driver's GPS: pickup → destination is still useful once on the trip
      if (target === "pickup") return res.status(409).json({ success: false, code: "NO_GPS", message: "Your GPS location is not available yet. Turn on location to get directions." });
      from = fromLngLat(ride.pickupLocation.coordinates);
    }
    // On the trip, directions go ALONG the passenger's chosen route (from the
    // point nearest the car); a driver who left it is led back onto it first.
    const line = ride.preferredRoute?.coordinates;
    const along = target === "dropoff" && ride.preferredRoute?.source === "osrm" && line?.length > 1;
    try {
      let nav, follows = false;
      if (along) {
        try { nav = await geo.navigateAlong(from, line); follows = true; }
        catch (e) { nav = null; }               // routing server could not follow it: fastest road instead
      }
      if (!nav) nav = await geo.navigate(from, fromLngLat(dest.coordinates));
      res.json({ success: true, target, destination: dest, from: [from.lat, from.lng], source: "osrm", followsChosenRoute: follows, ...chosen, ...nav });
    } catch (e) {
      const km = haversine(from.lat, from.lng, dest.coordinates[1], dest.coordinates[0]);
      res.json({
        success: true, target, destination: dest, from: [from.lat, from.lng], source: "straight_line",
        distanceKm: Math.round(km * 1.3 * 10) / 10, durationMin: Math.max(1, Math.round(km * 1.3 * 3)),
        coordinates: [[from.lat, from.lng], [dest.coordinates[1], dest.coordinates[0]]], steps: [],
        warning: "Road routing is unavailable right now — straight line shown.",
        ...chosen,
      });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
// ════════════════════════════════════════
//  @route  GET /api/rides/live/:token   PUBLIC — Guardian Mode live page (?format=json for data)
// ════════════════════════════════════════
exports.liveRide = async (req, res) => {
  try {
    const view = await rideShare.publicView(req.params.token);
    if (!view) return res.status(404).send('<h2 style="font-family:sans-serif;padding:20px">This trip link has expired or does not exist.</h2>');
    res.set('Cache-Control', 'no-store');
    if (req.query.format === 'json') return res.json({ success: true, trip: view });
    res.send(LIVE_PAGE);
  } catch (error) {
    res.status(500).send('<h2 style="font-family:sans-serif;padding:20px">Could not load this trip.</h2>');
  }
};

const LIVE_PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mehfooz Ride — Live trip</title>
<link rel="stylesheet" href="/map/leaflet/leaflet.css">
<style>body{margin:0;font-family:sans-serif;color:#222}#m{height:62vh}#i{padding:14px;line-height:1.5}
.st{font-weight:800;font-size:17px;margin-bottom:4px}.warn{color:#b71c1c;font-weight:700}.muted{color:#777;font-size:12px}</style>
</head><body><div id="m"></div><div id="i">Loading…</div>
<script src="/map/leaflet/leaflet.js"></script>
<script>
var map=L.map('m').setView([31.52,74.35],13),layers=L.layerGroup().addTo(map),fitted=false;
L.tileLayer('/map/tiles/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(map);
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
var LABEL={requested:'Looking for a driver',accepted:'Driver on the way to pickup',arrived:'Driver at pickup',otp_verified:'Starting',in_progress:'On the trip',completed:'Arrived safely ✅',cancelled:'Ride cancelled'};
function load(){fetch(location.pathname+'?format=json',{cache:'no-store'}).then(function(r){return r.json()}).then(function(d){
 var t=d.trip;layers.clearLayers();
 if(t.plannedRoute&&t.plannedRoute.length>1)L.polyline(t.plannedRoute,{color:'#d81b60',weight:5,opacity:.5}).addTo(layers);
 if(t.trail&&t.trail.length>1)L.polyline(t.trail,{color:t.offRoute?'#e53935':'#1e88e5',weight:4}).addTo(layers);
 if(t.pickupAt)L.circleMarker(t.pickupAt,{radius:7,color:'#2e7d32'}).addTo(layers).bindTooltip('Pickup');
 if(t.dropoffAt)L.circleMarker(t.dropoffAt,{radius:7,color:'#c62828'}).addTo(layers).bindTooltip('Destination');
 if(t.driverAt)L.marker(t.driverAt).addTo(layers).bindTooltip('Car');
 if(!fitted){var b=[].concat(t.plannedRoute||[]);if(t.driverAt)b.push(t.driverAt);if(b.length){map.fitBounds(b,{padding:[30,30]});fitted=true}}
 var p=t.progress;
 document.getElementById('i').innerHTML='<div class="st">'+esc(t.passenger)+' — '+esc(LABEL[t.status]||t.status)+'</div>'+
  '<div>'+esc(t.pickup)+' → '+esc(t.dropoff)+'</div>'+
  (t.driver?'<div>Driver: '+esc(t.driver.name)+' · '+esc(t.driver.vehicle)+' · <b>'+esc(t.driver.licensePlate)+'</b></div>':'')+
  (p?'<div>'+esc(p.remainingKm)+' km to go · about '+esc(p.etaMin)+' min</div>':'')+
  (t.offRoute?'<div class="warn">⚠️ The car is off the chosen route right now</div>':'')+
  (t.sosActivated?'<div class="warn">🆘 She pressed SOS on this trip — call her, or Police 15</div>':'')+
  (t.driverAtTime?'<div class="muted">Car location updated '+Math.round((Date.now()-new Date(t.driverAtTime))/1000)+' s ago · refreshes every 10 s</div>':'<div class="muted">Live car location appears once the driver is on the way</div>');
}).catch(function(){})}
load();setInterval(load,10000);
</script></body></html>`;

// ════════════════════════════════════════
//  @route  POST /api/rides/:id/guardian-sms   (passenger)  { event, results: [{ name, phone, status, reason }] }
//  Records the trip SMS her phone sent to her guardians from her own SIM.
// ════════════════════════════════════════
exports.recordGuardianSms = async (req, res) => {
  try {
    const event = ['ride_started', 'route_deviation', 'ride_completed'].includes(req.body?.event) ? req.body.event : null;
    if (!event) return res.status(400).json({ success: false, message: 'Unknown event' });
    const contacts = (Array.isArray(req.body?.results) ? req.body.results : []).slice(0, 10).map(r => ({
      name: String(r.name || '').slice(0, 60), phone: String(r.phone || '').slice(0, 20),
      status: ['sent', 'failed', 'unknown', 'unavailable'].includes(r.status) ? r.status : 'unknown',
      detail: `device_sms${r.reason ? `: ${String(r.reason).slice(0, 80)}` : ''}`,
    }));
    const ride = await Ride.findOneAndUpdate({ _id: req.params.id, passenger: req.user.id },
      { $push: { guardianNotifications: { event: `${event}_device_sms`, sentAt: new Date(), contacts } } }, { new: true });
    if (!ride) return res.status(404).json({ success: false, message: 'Ride not found' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
