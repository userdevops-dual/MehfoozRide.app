// tests/lifecycle.api.test.js — the complete ride lifecycle with two separate
// sessions (passenger + driver), checking that every step reaches the other
// side in real time from the SERVER (not from the other app):
//   request (mood) → accept (driver details + ETA) → navigation → arrived →
//   wrong OTP → correct OTP (ride:started) → live location + progress →
//   route deviation alert → passenger answers (trust / report) → re-alert →
//   safe drop-off request / cancel / request again → driver confirms (destination,
//   route and fare updated, original kept) → complete (ride:finished) →
//   rating → complaint → earnings, ride counts, history on both sides.
// Runs against a running backend:  node tests/lifecycle.api.test.js [http://localhost:5000]
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const path = require("path");
const mongoose = require("mongoose");
const { io } = require(path.join(__dirname, "..", "..", "node_modules", "socket.io-client"));

const HOST = process.argv[2] || "http://localhost:5000";
const BASE = HOST + "/api";
let passed = 0, failed = 0;
const sockets = [];
const check = (name, ok, detail = "") => {
  if (ok) { passed++; console.log(`  ✅ ${name}`); }
  else    { failed++; console.log(`  ❌ ${name} ${detail}`); }
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const api = async (token, method, p, body) => {
  const r = await fetch(BASE + p, {
    method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const login = async (email) => (await api(null, "POST", "/auth/login", { email, password: "password123" })).body.token;
const connect = (token) => new Promise((resolve, reject) => {
  const s = io(HOST, { transports: ["websocket"], auth: { token } });
  s.events = []; s.onAny((event, payload) => s.events.push({ event, payload, at: Date.now() }));
  s.on("connect", () => resolve(s)); s.on("connect_error", reject); sockets.push(s);
});
const waitFor = async (s, event, pred = () => true, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const hit = s.events.find(e => e.event === event && pred(e.payload)); if (hit) return hit.payload; await sleep(100); }
  return null;
};
const count = (s, event, pred = () => true) => s.events.filter(e => e.event === event && pred(e.payload)).length;

// Gulberg → Liberty Market (real places, real road route)
const PICKUP = [74.3480, 31.5175], LIBERTY = [74.3446, 31.5108];
const DRIVER_START = [74.3520, 31.5230];

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection;
  const Rides = db.collection("rides"), Users = db.collection("users"), Complaints = db.collection("complaints");

  const [sana, mariam] = await Promise.all([login("sana@demo.com"), login("mariam@demo.com")]);
  check("passenger and driver log in (separate sessions)", sana && mariam);
  const ids = await Users.find({ email: { $in: ["sana@demo.com", "mariam@demo.com"] } }).project({ _id: 1, email: 1 }).toArray();
  const sanaId = ids.find(u => u.email === "sana@demo.com")._id, mariamId = ids.find(u => u.email === "mariam@demo.com")._id;
  await Rides.updateMany({ $or: [{ passenger: sanaId }, { driver: mariamId }], status: { $in: ["requested", "accepted", "arrived", "in_progress"] } },
    { $set: { status: "cancelled", cancelReason: "Lifecycle test setup" } });
  // Only this driver online, so the request is offered to her
  const others = await Users.find({ role: "driver", isOnline: true, _id: { $ne: mariamId } }).project({ _id: 1 }).toArray();
  await Users.updateMany({ _id: { $in: others.map(o => o._id) } }, { $set: { isOnline: false } });

  const statsBefore = (await api(mariam, "GET", "/driver/stats")).body.stats || {};
  const userBefore = await Users.findOne({ _id: mariamId }, { projection: { totalRides: 1 } });
  const paxBefore = await Users.findOne({ _id: sanaId }, { projection: { totalRides: 1 } });

  console.log("\nDriver online + GPS");
  const drv = await connect(mariam);
  const online = await api(mariam, "PUT", "/driver/online", { isOnline: true });
  check("driver goes online", online.body.isOnline === true, JSON.stringify(online.body));
  drv.emit("driver:location", { coordinates: DRIVER_START, accuracy: 8 });
  await sleep(800);
  const me = await Users.findOne({ _id: mariamId }, { projection: { location: 1, locationUpdatedAt: 1 } });
  check("driver GPS stored on the server", me?.location?.coordinates?.[0] === DRIVER_START[0] && Date.now() - me.locationUpdatedAt < 10000);

  console.log("\nRequest with mood preference");
  const pax = await connect(sana);
  const est = await api(sana, "POST", "/rides/estimate", { pickupCoordinates: PICKUP, dropoffCoordinates: LIBERTY, rideType: "economy" });
  const nRoutes = est.body.routes?.length || 0;
  check("passenger is offered the road routes to choose from", nRoutes >= 1, JSON.stringify(est.body).slice(0, 150));
  const pick = nRoutes > 1 ? 1 : 0;                     // choose Route 2 when there is one
  console.log(`    (${nRoutes} route(s) found — choosing Route ${pick + 1})`);
  const booked = await api(sana, "POST", "/rides", {
    pickupAddress: "Gulberg (Walton Field), Lahore", dropoffAddress: "Liberty Market, Gulberg, Lahore",
    rideType: "economy", moodPreference: "talkative", pickupCoordinates: PICKUP, dropoffCoordinates: LIBERTY,
    routeIndex: est.body.routes?.[pick]?.index ?? pick,
  });
  const id = booked.body.ride?._id;
  check("passenger books a ride", booked.status === 201 && id, JSON.stringify(booked.body).slice(0, 200));
  const offer = await waitFor(drv, "ride:incoming", p => String(p.rideId) === String(id));
  check("driver receives the request in real time", !!offer);
  const offerMood = offer?.moodPreference || offer?.stops?.[0]?.moodPreference;
  check("request carries the passenger's mood (talkative)", offerMood === "talkative", offerMood);
  const offRoute = offer?.chosenRoute || offer?.stops?.[0]?.chosenRoute;
  check(`driver sees the passenger's chosen route (Route ${pick + 1})`, offRoute?.number === pick + 1 && offRoute.optionsCount === nRoutes && offRoute.coordinates?.length > 1, JSON.stringify(offRoute && { ...offRoute, coordinates: offRoute.coordinates?.length }));
  check("route label for the driver", new RegExp(`^Route ${pick + 1}`).test(offRoute?.label || ""), offRoute?.label);

  console.log("\nAccept → passenger notified with driver details + ETA");
  const acc = await api(mariam, "PUT", `/rides/${id}/accept`);
  check("driver accepts", acc.status === 200, JSON.stringify(acc.body).slice(0, 200));
  check("accepted ride shows the mood to the driver", acc.body.stops?.[0]?.moodPreference === "talkative");
  check("accepted ride shows the chosen route to the driver", acc.body.stops?.[0]?.chosenRoute?.number === pick + 1);
  const found = await waitFor(pax, "ride:driver-found", p => String(p.rideId) === String(id));
  check("passenger gets driver-found immediately", !!found);
  check("…with name, vehicle and plate", !!(found?.driver?.name && found.driver.licensePlate !== undefined && "vehicle" in found.driver));
  check("…with rating field and photo field", found && "rating" in found.driver && "photo" in found.driver);
  check("…with the driver's current location", Array.isArray(found?.driver?.location));
  check("…with a real ETA to pickup", found?.toPickup?.etaMin >= 1 && found.toPickup.distanceKm > 0, JSON.stringify(found?.toPickup));

  console.log("\nDriver navigation to pickup");
  const nav1 = await api(mariam, "GET", `/rides/${id}/navigation?lat=${DRIVER_START[1]}&lng=${DRIVER_START[0]}`);
  check("navigation targets the pickup", nav1.body.target === "pickup", JSON.stringify(nav1.body).slice(0, 200));
  check("…with a road route, distance and time", nav1.body.coordinates?.length > 2 && nav1.body.distanceKm > 0 && nav1.body.durationMin >= 1);
  check("…with turn-by-turn steps", nav1.body.steps?.length > 1 && typeof nav1.body.steps[0].instruction === "string", JSON.stringify(nav1.body.steps?.slice(0, 2)));
  const navOther = await api(sana, "GET", `/rides/${id}/navigation`);
  check("passenger cannot use driver navigation", navOther.status === 404);

  drv.emit("driver:location", { coordinates: [74.3500, 31.5200], rideIds: [id], accuracy: 8 });
  const toPick = await waitFor(pax, "driver:location:update", p => String(p.rideId) === String(id) && p.toPickup);
  check("passenger sees the driver moving + ETA before pickup", !!toPick?.toPickup && Array.isArray(toPick.coordinates));

  console.log("\nArrival + OTP");
  await api(mariam, "PUT", `/rides/${id}/arrived`);
  check("passenger told 'driver arrived' by the server", !!(await waitFor(pax, "ride:driver-at-pickup", p => String(p.rideId) === String(id))));
  const wrong = await api(mariam, "POST", `/rides/${id}/verify-otp`, { otp: booked.body.ride.otp === "1111" ? "2222" : "1111" });
  check("wrong OTP rejected, ride not started", wrong.status === 400 && wrong.body.remainingAttempts === 2);
  const ok = await api(mariam, "POST", `/rides/${id}/verify-otp`, { otp: booked.body.ride.otp });
  check("correct OTP starts the ride", ok.status === 200 && ok.body.ride?.status === "in_progress");
  const started = await waitFor(pax, "ride:started", p => String(p.rideId) === String(id));
  check("passenger gets ride:started from the server (no driver-app relay)", !!started);
  await sleep(600);
  check("ride:started is sent once (no duplicate)", count(pax, "ride:started", p => String(p.rideId) === String(id)) === 1);

  console.log("\nLive tracking along the planned route");
  const ride = (await api(sana, "GET", `/rides/${id}`)).body.ride;
  const route = ride.plannedRoute;
  check("planned road route available", route?.length > 3);
  for (let i = 0; i < Math.min(4, route.length); i++) {
    drv.emit("driver:location", { coordinates: route[i], rideIds: [id], accuracy: 8 });
    await sleep(250);
  }
  const live = await waitFor(pax, "driver:location:update", p => String(p.rideId) === String(id) && p.progress);
  check("passenger gets live position with remaining km + ETA", live?.progress?.remainingKm >= 0 && live.progress.etaMin >= 1, JSON.stringify(live?.progress));
  const navTrip = await api(mariam, "GET", `/rides/${id}/navigation?lat=${route[1][1]}&lng=${route[1][0]}`);
  check("driver navigation now targets the destination", navTrip.body.target === "dropoff" && navTrip.body.steps?.length > 0);
  check("driver navigation follows the passenger's chosen route", navTrip.body.followsChosenRoute === true && /^Route/.test(navTrip.body.routeLabel), JSON.stringify({ f: navTrip.body.followsChosenRoute, l: navTrip.body.routeLabel }));
  // every point of the directions stays close to her chosen route
  const { locate } = require("../services/routeMonitor");
  const off = Math.max(...navTrip.body.coordinates.map(([la, ln]) => locate([ln, la], route).offM));
  check("…the directions stay on her route (max " + Math.round(off) + " m from it)", off < 150);

  console.log("\nRoute deviation");
  const far = [route[2][0] + 0.012, route[2][1] + 0.010];   // ~1.5 km off the route
  for (let i = 0; i < 5; i++) { drv.emit("driver:location", { coordinates: [far[0] + i * 0.0003, far[1]], rideIds: [id], accuracy: 8 }); await sleep(300); }
  const dev = await waitFor(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.status === "deviated");
  check("passenger alerted: route deviation detected", !!dev, "");
  check("…naming her chosen route", /not following your chosen Route/.test(dev?.message || ""), dev?.message);
  check("…with how far off the route", dev?.offRouteM > 300, dev?.offRouteM);
  const noisy = await waitFor(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.status === "deviated" && p.again, 600);
  check("no repeat alert while the distance stays similar", !noisy);
  let r = await Rides.findOne({ _id: new mongoose.Types.ObjectId(id) });
  check("deviation episode stored with time and location", r.routeDeviations?.length === 1 && r.routeDeviations[0].startedAt && r.routeDeviations[0].startLocation?.length === 2);

  const trust = await api(sana, "POST", `/rides/${id}/route-deviation/response`, { response: "trust" });
  check("passenger answers 'I trust this route' → saved, monitoring on", trust.status === 200 && trust.body.monitoring === true);
  const follow = await api(sana, "POST", `/rides/${id}/route-deviation/response`, { response: "follow_route" });
  check("passenger answers 'Follow my route'", follow.status === 200);
  const fr = await waitFor(drv, "ride:follow-route-request", p => String(p.rideId) === String(id));
  check("driver is told to follow her route, with the route to draw", /follow her chosen route/.test(fr?.message || "") && fr.chosenRoute?.coordinates?.length > 1);
  const navBack = await api(mariam, "GET", `/rides/${id}/navigation?lat=${far[1]}&lng=${far[0]}`);
  check("off-route driver's directions lead back onto the chosen route", navBack.body.followsChosenRoute === true && navBack.body.steps?.length > 0);
  const report = await api(sana, "POST", `/rides/${id}/route-deviation/response`, { response: "report" });
  check("passenger reports the route as suspicious → complaint created", report.status === 200 && report.body.complaintId);
  const badAnswer = await api(sana, "POST", `/rides/${id}/route-deviation/response`, { response: "ignore-forever" });
  check("unknown answers are rejected", badAnswer.status === 400);
  const driverAnswer = await api(mariam, "POST", `/rides/${id}/route-deviation/response`, { response: "trust" });
  check("driver cannot answer for the passenger", driverAnswer.status === 404);
  r = await Rides.findOne({ _id: new mongoose.Types.ObjectId(id) });
  check("answers stored on the episode", r.routeDeviations[0].responses?.map(x => x.response).join(",") === "trust,follow_route,report");
  const rc = await Complaints.findOne({ _id: new mongoose.Types.ObjectId(report.body.complaintId) });
  check("route report linked to ride, passenger and driver", rc && String(rc.ride) === id && String(rc.driver) === String(mariamId) && rc.category === "route_deviation");

  // Further away after "trust" → she is alerted again
  const farther = [route[2][0] + 0.035, route[2][1] + 0.030];
  for (let i = 0; i < 3; i++) { drv.emit("driver:location", { coordinates: farther, rideIds: [id], accuracy: 8 }); await sleep(300); }
  const again = await waitFor(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.again);
  check("alerted again when the car goes much further (trust does not silence it)", !!again);
  // Back on route, then off again → a new episode + a new alert
  for (let i = 0; i < 4; i++) { drv.emit("driver:location", { coordinates: route[3], rideIds: [id], accuracy: 8 }); await sleep(300); }
  check("back-on-route update sent", !!(await waitFor(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.status === "back_on_route")));
  const before = count(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.status === "deviated" && !p.again);
  for (let i = 0; i < 4; i++) { drv.emit("driver:location", { coordinates: [route[3][0] + 0.02, route[3][1] + 0.018], rideIds: [id], accuracy: 8 }); await sleep(300); }
  await sleep(800);
  check("a new deviation later raises a new alert", count(pax, "ride:route-deviation", p => String(p.rideId) === String(id) && p.status === "deviated" && !p.again) === before + 1);
  for (let i = 0; i < 4; i++) { drv.emit("driver:location", { coordinates: route[3], rideIds: [id], accuracy: 8 }); await sleep(300); }

  console.log("\nSafe drop-off");
  const near = await api(sana, "GET", `/geo/safe-places?lat=${route[3][1]}&lng=${route[3][0]}&type=police`);
  const place = near.body.places?.[0];
  check("real nearby police stations from OpenStreetMap", near.status === 200 && place?.name && place.lat, JSON.stringify(near.body).slice(0, 200));
  const added = await api(sana, "POST", `/rides/${id}/safe-points`, { name: place.name, type: "police", address: place.address, coordinates: [place.lng, place.lat], source: "osm" });
  const pointId = added.body.safePoints?.[0]?._id;
  check("passenger marks it as a safe point; driver notified", added.status === 201 && !!(await waitFor(drv, "ride:safe-points-updated", p => String(p.rideId) === String(id))));
  const reqd = await api(sana, "POST", `/rides/${id}/safe-points/${pointId}/request`);
  check("passenger requests a safe drop-off", reqd.status === 200);
  check("driver gets the request with the location", !!(await waitFor(drv, "ride:safe-point-requested", p => String(p.rideId) === String(id) && p.point?.name === place.name)));
  const cancel = await api(sana, "DELETE", `/rides/${id}/safe-point-request`);
  check("passenger can cancel before the driver confirms", cancel.status === 200 && !!(await waitFor(drv, "ride:safe-point-request-cancelled", p => String(p.rideId) === String(id))));
  const ackNone = await api(mariam, "PUT", `/rides/${id}/safe-point-ack`);
  check("nothing to confirm after cancellation", ackNone.status === 404);
  await api(sana, "POST", `/rides/${id}/safe-points/${pointId}/request`);
  const fareBefore = (await Rides.findOne({ _id: new mongoose.Types.ObjectId(id) })).estimatedFare;
  const ack = await api(mariam, "PUT", `/rides/${id}/safe-point-ack`);
  check("driver confirms the drop-off", ack.status === 200 && ack.body.destinationChanged === true, JSON.stringify(ack.body).slice(0, 200));
  const paxAck = await waitFor(pax, "ride:safe-point-acknowledged", p => String(p.rideId) === String(id) && p.destinationChanged);
  check("passenger sees the confirmation + new destination + new estimate", paxAck?.dropoffLocation?.coordinates?.[0] === place.lng && paxAck.estimatedFare > 0);
  r = await Rides.findOne({ _id: new mongoose.Types.ObjectId(id) });
  check("original destination preserved", r.originalDropoffLocation?.coordinates?.[0] === LIBERTY[0]);
  check("destination change recorded (from, to, times, fares)", r.destinationChanges?.length === 1 && r.destinationChanges[0].oldEstimatedFare === fareBefore && r.destinationChanges[0].confirmedAt);
  check("planned route recalculated to the safe point", r.preferredRoute.summary.startsWith("Safe drop-off") && r.preferredRoute.coordinates.length > 1);
  const cantCancel = await api(sana, "DELETE", `/rides/${id}/safe-point-request`);
  check("a confirmed drop-off cannot be silently cancelled", cantCancel.status === 400);

  console.log("\nGuardian live link");
  const full = (await api(sana, "GET", `/rides/${id}`)).body.ride;
  check("passenger has a private live link", /\/api\/rides\/live\//.test(full.shareLink || ""));
  const token = full.shareLink.split("/live/")[1];
  const pub = await (await fetch(`${HOST}/api/rides/live/${token}?format=json`)).json();
  check("link shows live trip, driver and vehicle", pub.trip?.status === "in_progress" && pub.trip.driver?.licensePlate !== undefined && Array.isArray(pub.trip.driverAt));
  check("link hides phone numbers and OTP", !JSON.stringify(pub).match(/phone|otp|\+92/i));
  const page = await (await fetch(`${HOST}/api/rides/live/${token}`)).text();
  check("live page loads its map from this server", page.includes("/map/leaflet/leaflet.js") && page.includes("/map/tiles/"));
  const bad = await fetch(`${HOST}/api/rides/live/not-a-real-token`);
  check("unknown link → 404", bad.status === 404);
  const driverView = (await api(mariam, "GET", `/rides/${id}`)).body.ride;
  check("driver never receives the link or OTP", !driverView.shareLink && !driverView.otp);

  console.log("\nComplete → passenger completion screen data");
  const end = r.preferredRoute.coordinates[r.preferredRoute.coordinates.length - 1];
  drv.emit("driver:location", { coordinates: end, rideIds: [id], accuracy: 8 });
  await sleep(500);
  const done = await api(mariam, "PUT", `/rides/${id}/complete`);
  check("driver completes the ride", done.status === 200, JSON.stringify(done.body).slice(0, 200));
  const fin = await waitFor(pax, "ride:finished", p => String(p.rideId) === String(id));
  check("passenger gets ride:finished from the server", !!fin);
  check("…with final fare, distance, duration, pickup, destination, driver", fin?.fare > 0 && fin.distanceKm > 0 && fin.durationMinutes >= 1 && fin.pickup && fin.dropoff && fin.driver?.name);
  const after = (await api(sana, "GET", `/rides/${id}`)).body.ride;
  check("completed ride readable by passenger with fare + settlement", after.status === "completed" && after.settlement?.payable === after.actualFare && after.settlement.method === "cash");

  console.log("\nRating + complaint (independent)");
  const rate = await api(sana, "POST", `/rides/${id}/rate`, { stars: 4, comment: "Lifecycle test feedback" });
  check("passenger rates 1–5 with feedback", rate.status === 201 && rate.body.rating?.comment === "Lifecycle test feedback");
  check("driver's average rating updated", rate.body.driverRating?.count >= 1);
  const comp = await api(sana, "POST", `/rides/${id}/complaints`, { category: "unsafe_driving", description: "Lifecycle test: braking hard at signals", feedback: "test" });
  check("passenger submits a complaint after rating", comp.status === 201);
  const short = await api(sana, "POST", `/rides/${id}/complaints`, { category: "other", description: "bad" });
  check("complaint needs a description", short.status === 400);
  const badCat = await api(sana, "POST", `/rides/${id}/complaints`, { category: "nope", description: "long enough description" });
  check("complaint category validated", badCat.status === 400);
  const stranger = await api(mariam, "POST", `/rides/${id}/complaints`, { category: "other", description: "driver complaining about herself" });
  check("only the ride's passenger can complain", stranger.status === 404);
  const mine = await api(sana, "GET", `/rides/${id}/complaints`);
  check("passenger sees her complaints for the ride", mine.body.complaints?.length === 2);
  const saved = await Complaints.findOne({ _id: new mongoose.Types.ObjectId(comp.body.complaint._id) });
  check("complaint stored with passenger, driver, ride, category, text, time", String(saved.passenger) === String(sanaId) && String(saved.driver) === String(mariamId) && String(saved.ride) === id && saved.category === "unsafe_driving" && saved.createdAt);

  console.log("\nEarnings, counts, history");
  const statsAfter = (await api(mariam, "GET", "/driver/stats")).body.stats || {};
  const userAfter = await Users.findOne({ _id: mariamId }, { projection: { totalRides: 1 } });
  const paxAfter = await Users.findOne({ _id: sanaId }, { projection: { totalRides: 1 } });
  check("driver completed-ride count +1", userAfter.totalRides === (userBefore.totalRides || 0) + 1);
  check("passenger ride count +1", paxAfter.totalRides === (paxBefore.totalRides || 0) + 1);
  const earnKey = ["totalEarnings", "earnings", "totalEarned"].find(k => typeof statsAfter[k] === "number");
  check("driver earnings include this ride", earnKey && statsAfter[earnKey] > (statsBefore[earnKey] || 0), JSON.stringify(statsAfter).slice(0, 200));
  const hp = await api(sana, "GET", "/rides/my-rides?status=completed&limit=5");
  const hd = await api(mariam, "GET", "/rides/my-rides?status=completed&limit=5");
  check("ride in passenger history", hp.body.rides?.some(x => String(x._id) === id));
  check("ride in driver history", hd.body.rides?.some(x => String(x._id) === id));

  // Admin sees both kinds of complaints
  const adminTok = (await api(null, "POST", "/auth/login", { email: "+923009999001", password: "admin123" })).body.token;
  check("admin logs in", !!adminTok);
  const ac = await api(adminTok, "GET", "/admin/complaints");
  check("admin sees both stand-alone complaints (route report + written)", ac.body.complaints?.filter(c => c.kind === "complaint" && String(c.ride?._id) === id).length === 2);

  console.log("\nChoosing Route 2 on a longer trip");
  const EMPORIUM = [74.2665, 31.4672];
  const est2 = await api(sana, "POST", "/rides/estimate", { pickupCoordinates: PICKUP, dropoffCoordinates: EMPORIUM, rideType: "economy" });
  const n2 = est2.body.routes?.length || 0;
  console.log(`    (${n2} routes found for Gulberg → Emporium Mall)`);
  check("a longer trip offers more than one route", n2 > 1);
  if (n2 > 1) {
    const b2 = await api(sana, "POST", "/rides", { pickupAddress: "Gulberg", dropoffAddress: "Emporium Mall, Johar Town", rideType: "economy",
      pickupCoordinates: PICKUP, dropoffCoordinates: EMPORIUM, routeIndex: est2.body.routes[1].index });
    const id2 = b2.body.ride?._id;
    const o2 = await waitFor(drv, "ride:incoming", p => String(p.rideId) === String(id2));
    const cr = o2?.chosenRoute || o2?.stops?.[0]?.chosenRoute;
    check(`driver's request says "Route 2 of ${n2}"`, new RegExp(`^Route 2 of ${n2}`).test(cr?.label || ""), cr?.label);
    check("…and it is the second route, not the fastest", Math.abs(cr?.distanceKm - est2.body.routes[1].distanceKm) < 0.05);
    await api(sana, "PUT", `/rides/${id2}/cancel`, { reason: "Lifecycle test: route choice check" });
  }

  // Clean-up: test complaints + rating, driver back offline
  await Complaints.deleteMany({ ride: new mongoose.Types.ObjectId(id) });
  await api(mariam, "PUT", "/driver/online", { isOnline: false });
  await Users.updateMany({ _id: { $in: others.map(o => o._id) } }, { $set: { isOnline: true } });

  sockets.forEach(s => s.close());
  await mongoose.disconnect();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error("Test crashed:", e); sockets.forEach(s => s.close()); process.exit(1); });
