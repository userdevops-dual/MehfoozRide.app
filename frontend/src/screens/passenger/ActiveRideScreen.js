// frontend/src/screens/passenger/ActiveRideScreen.js
// FIXED: OTP modal now ONLY shows the code — no manual entry box (passenger shows, driver enters)
// Full active ride: real GPS, live fare, route deviation, SOS, fake call, guardian notifications

import React, { useState, useEffect, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet,
  Alert, Modal, ScrollView, Share, Image, Linking, Vibration,
} from 'react-native';
import OSMMap from '../../components/OSMMap';
import LinearGradient from 'react-native-linear-gradient';
import Geolocation from '@react-native-community/geolocation';
import { rideAPI, fullUrl, authImage } from '../../services/api';
import { sendSmsToContacts, reasonText } from '../../services/sms';
import {
  onEvent, onDriverLocation, onRouteDeviation, onRideStarted, onRideFinished, onRideCancelled, onDriverArrived,
  onGuardianNotified, onOTPWarning, onFakeRideAlert, offEvent,
} from '../../services/socket';
import { useAuth } from '../../context/AuthContext';
import { C, GRAD } from '../../utils/theme';

const LIVE_FARE_REFRESH_MS = 20000;
// Safety net for missed socket events (phone sleeping, network switch): the
// ride's status is also read from the server every few seconds.
const STATUS_POLL_MS = 6000;

const STATUS_TEXT = {
  accepted:    { title: '🚗 Your driver is on the way', color: '#2D7FF9' },
  arrived:     { title: '📍 Your driver has arrived', color: '#8E44AD' },
  in_progress: { title: '✅ Your Ride Has Started', color: '#27AE60' },
};

const DEVIATION_OPTIONS = [
  { id: 'follow_route', label: '🛣️ Follow My Route',   hint: 'Your driver is told to go back to the route you chose.',               bg: '#C84B7A' },
  { id: 'trust',  label: '👍 I Trust This Route',      hint: 'The change is fine. You will still be alerted if it happens again.', bg: '#27AE60' },
  { id: 'review', label: '🔍 Wait / Review Route',     hint: 'Show me the planned route and where the car is.',                     bg: '#2D7FF9' },
  { id: 'report', label: '🚩 Report Suspicious Route', hint: 'Sent to the safety team with the car\'s location.',                  bg: '#E67E22' },
  { id: 'safe_drop', label: '🛡️ Drop Me at a Safe Point', hint: 'Choose a nearby police station, hospital or public place.',          bg: '#8E44AD' },
  { id: 'sos',    label: '🆘 SOS',                     hint: 'Emergency help now.',                                                 bg: '#E74C3C' },
];

export default function ActiveRideScreen({ navigation, route }) {
  const { ride, driver } = route?.params || {};

  const [rideTime,          setRideTime]          = useState(0);
  // ── FIXED: otpVerified starts false; becomes true when driver enters OTP ──
  // The passenger ONLY shows the OTP. The driver enters it on their screen.
  // We listen for the socket event 'ride:otp-verified' to unlock the ride.
  const [otpVerified,       setOtpVerified]        = useState(false);
  const [showOtpModal,      setShowOtpModal]       = useState(true);
  const [driverLoc,         setDriverLoc]          = useState(null);
  const [myLocation,        setMyLocation]         = useState(null);
  // Live fare comes from the server (same rules as the final fare): driver's GPS track + elapsed time
  const [liveFare,          setLiveFare]           = useState(ride?.farePerPassenger || ride?.estimatedFare || null);
  const [distanceTravelled, setDistanceTravelled]  = useState(0);
  const [safePoints,        setSafePoints]         = useState([]);   // marked on this ride
  const [shareLink,         setShareLink]          = useState(ride?.shareLink || null);   // Guardian Mode live link
  const [tripSmsDone,       setTripSmsDone]        = useState(null);   // null = not checked yet; true = already texted
  const [guardianBanner,    setGuardianBanner]     = useState(null);
  // Route monitoring — the server compares the driver's GPS with the route chosen at booking
  const [offRoute,          setOffRoute]           = useState(null);   // { offRouteM } while off-route
  const [progress,          setProgress]           = useState(null);   // { remainingKm, etaMin, progressPct }
  const [toPickup,          setToPickup]           = useState(null);   // { distanceKm, etaMin } before pickup
  const [track,             setTrack]              = useState([]);     // driven path [[lat, lng], ...]
  const [plannedLine,       setPlannedLine]        = useState(
    (ride?.preferredRoute?.coordinates || []).map(([lng, lat]) => [lat, lng]));
  const [rideStatus,        setRideStatus]         = useState(ride?.status || 'accepted');
  const [routeLabel,        setRouteLabel]         = useState(null);   // "Route 2 of 3 via …"
  const [driverInfo,        setDriverInfo]         = useState(driver || null);   // refreshed from the server
  const [dropoff,           setDropoff]            = useState(ride?.dropoffLocation || null);
  const [deviationAlert,    setDeviationAlert]     = useState(null);   // { message, offRouteM, again }
  const [reviewing,         setReviewing]          = useState(false);  // map zoomed to planned vs actual
  const [reviewKey,         setReviewKey]          = useState(0);
  const [safeRequest,       setSafeRequest]        = useState(null);   // { name, acknowledged, fare }
  const finishedRef = useRef(false);

  const { user } = useAuth();
  const startTime = useRef(null);
  const rideTimeRef = useRef(0); // latest values for socket callbacks registered once
  rideTimeRef.current = rideTime;
  const myLocationRef = useRef(null);
  myLocationRef.current = myLocation;

  // ── Passenger GPS (for the map and SOS) ──────────────────────────────────
  useEffect(() => {
    const watchId = Geolocation.watchPosition(
      pos => setMyLocation({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      // On GPS error keep the last real fix — never substitute a made-up location
      () => {},
      { enableHighAccuracy: true, distanceFilter: 10 }
    );
    return () => Geolocation.clearWatch(watchId);
  }, []);

  // ── Live fare from the server while the ride is in progress ──────────────
  useEffect(() => {
    if (!otpVerified || !ride?._id) return;
    const load = () => rideAPI.getLiveFare(ride._id)
      .then(res => { setLiveFare(res.liveFare); setDistanceTravelled(res.travelledKm || 0); })
      .catch(() => {});        // keep the last known value
    load();
    const t = setInterval(load, LIVE_FARE_REFRESH_MS);
    return () => clearInterval(t);
  }, [otpVerified]);

  // ── Read the ride from the server: on open and every few seconds ──────────
  const goComplete = (r) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    navigation.replace('RideComplete', { ride: r, driver: r.driver || driverInfo, rideTime: (r.durationMinutes || 0) * 60 });
  };
  const goCancelled = (message) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    Alert.alert('Ride Cancelled', message || 'This ride was cancelled.', [
      { text: 'OK', onPress: () => navigation.replace('PassengerHome') },
    ]);
  };
  const syncFromServer = (first = false) => {
    if (!ride?._id || finishedRef.current) return;
    rideAPI.getById(ride._id).then(res => {
      const r = res.ride || {};
      const status = r.status;
      if (r.driver) setDriverInfo(d => ({ ...(d || {}), ...r.driver, verification: r.driverVerification || d?.verification }));
      if (r.dropoffLocation) setDropoff(r.dropoffLocation);
      if (r.routeLabel) setRouteLabel(r.routeLabel);
      if (r.plannedRoute?.length > 1) setPlannedLine(r.plannedRoute.map(([lng, lat]) => [lat, lng]));
      if (r.lastProgress?.remainingKm != null && status === 'in_progress') setProgress(p => p || r.lastProgress);
      setOffRoute(r.routeDeviationActive ? { offRouteM: r.lastProgress?.offRouteM } : null);
      setSafePoints(r.safePoints || []);
      const req = r.safePointRequest?.pointId && (r.safePoints || []).find(p => String(p._id) === String(r.safePointRequest.pointId));
      setSafeRequest(req ? { name: req.name, acknowledged: !!r.safePointRequest.acknowledgedAt } : null);
      if (r.shareLink) setShareLink(r.shareLink);
      if (first) {
        if (r.routeCoordinates?.length) setTrack(r.routeCoordinates.map(p => [p.coordinates[1], p.coordinates[0]]));
        setTripSmsDone((r.guardianNotifications || []).some(n => n.event === 'ride_started_device_sms'));
      }
      if (status) setRideStatus(status);
      if (status === 'in_progress') {
        if (!startTime.current) {
          startTime.current = r.startedAt ? new Date(r.startedAt).getTime() : Date.now();
          setRideTime(Math.max(0, Math.round((Date.now() - startTime.current) / 1000)));
        }
        setOtpVerified(true);
        setShowOtpModal(false);
      } else if (status === 'completed') {
        goComplete(r);
      } else if (status === 'cancelled') {
        goCancelled(r.cancelReason);
      }
    }).catch(() => {});      // offline: keep what is on screen, the next poll retries
  };
  useEffect(() => {
    syncFromServer(true);
    const t = setInterval(() => syncFromServer(false), STATUS_POLL_MS);
    return () => clearInterval(t);
  }, []);

  // ── Socket listeners ──────────────────────────────────────────────────────
  useEffect(() => {
    onDriverLocation(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;   // pooled: other passengers' updates
      if (!data?.coordinates) return;
      const [lng, lat] = data.coordinates;
      setDriverLoc({ latitude: lat, longitude: lng });
      if (data.toPickup) setToPickup(data.toPickup);
      if (data.progress) {
        setProgress(data.progress);
        setTrack(t => [...t.slice(-500), [lat, lng]]);
        setOffRoute(data.routeDeviationActive ? { offRouteM: data.progress.offRouteM } : null);
      }
    });

    onRouteDeviation(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;
      if (data.status === 'back_on_route') {
        setOffRoute(null);
        setGuardianBanner(data.message);
        setTimeout(() => setGuardianBanner(null), 5000);
        return;
      }
      setOffRoute({ offRouteM: data.offRouteM });
      setDeviationAlert({ message: data.message, offRouteM: data.offRouteM, again: !!data.again });
      Vibration.vibrate([0, 500, 250, 500]);
    });

    onGuardianNotified(data => {
      setGuardianBanner(data.message);
      setTimeout(() => setGuardianBanner(null), 5000);
    });

    onOTPWarning(data => {
      Alert.alert('⚠️ Safety Alert', data.message, [
        { text: 'OK' },
        { text: '🆘 SOS', style: 'destructive', onPress: handleSOS },
      ]);
    });

    // When the driver enters the correct OTP the server emits 'ride:started'
    // Ride is now officially started — hide OTP modal, start timer
    onRideStarted(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;
      setRideStatus('in_progress');
      setOtpVerified(true);
      setShowOtpModal(false);
      if (!startTime.current) startTime.current = data?.startTime ? new Date(data.startTime).getTime() : Date.now();
      Vibration.vibrate(300);
    });

    const offArrived = onDriverArrived(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;
      setRideStatus('arrived');
      setShowOtpModal(true);
      Vibration.vibrate([0, 300, 150, 300]);
    });

    // Driver completed the ride — the server sends the final fare
    onRideFinished(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;
      // Full ride record (final fare, distance, duration) comes from the server
      rideAPI.getById(ride._id)
        .then(res => goComplete(res.ride))
        .catch(() => goComplete({ ...ride, status: 'completed', actualFare: data.fare, farePerPassenger: data.farePerPassenger,
          durationMinutes: data.durationMinutes, billedDistanceKm: data.distanceKm }));
    });

    onFakeRideAlert(data => {
      if (data?.rideId && String(data.rideId) !== String(ride?._id)) return;
      goCancelled(data.message);
    });

    // Safe points may have changed on the Safe Points screen
    const offFocus = navigation.addListener('focus', () => {
      if (ride?._id) rideAPI.getById(ride._id).then(r => setSafePoints(r.ride?.safePoints || [])).catch(() => {});
    });
    const offAck = onEvent('ride:safe-point-acknowledged', d => {
      if (String(d?.rideId) !== String(ride?._id)) return;
      if (d.dropoffLocation) setDropoff(d.dropoffLocation);
      if (d.plannedRoute?.length > 1) { setPlannedLine(d.plannedRoute.map(([lng, lat]) => [lat, lng])); setOffRoute(null); }
      setSafeRequest({ name: d.point?.name, acknowledged: true, fare: d.estimatedFare });
      if (d.estimatedFare != null) setLiveFare(f => f ?? d.estimatedFare);
      Alert.alert('✅ Safe drop-off confirmed',
        `Your driver is taking you to ${d.point?.name || 'your safe point'}.`
        + (d.destinationChanged ? `\n\nYour destination was changed. New estimated fare: Rs ${d.estimatedFare}. The final fare is based on the actual trip.` : ''));
    });
    // The driver raised SOS on this ride
    const offSos = onEvent('sos:raised', d => {
      if (String(d?.rideId) === String(ride?._id) && d.byRole === 'driver') Alert.alert('🆘 Driver raised SOS', 'Your driver pressed SOS. The safety team has been alerted. Use SOS too if you need help.');
    });

    // The driver cancelled (e.g. could not reach the pickup)
    const offCancelled = onRideCancelled(data => {
      if (String(data?.rideId) !== String(ride?._id)) return;
      goCancelled(data.message);
    });

    return () => {
      offEvent('driver:location:update');
      offEvent('ride:route-deviation');
      offEvent('guardian:notified');
      offEvent('ride:otp-warning');
      offEvent('ride:started');
      offEvent('ride:finished');
      offEvent('ride:fake-ride-alert');
      offCancelled && offCancelled();
      offFocus && offFocus(); offAck && offAck(); offSos && offSos(); offArrived && offArrived();
    };
  }, []);

  // ── Ride timer starts only after OTP verified by driver ──────────────────
  useEffect(() => {
    if (!otpVerified) return;
    if (!startTime.current) startTime.current = Date.now();
    const t = setInterval(() => setRideTime(s => s + 1), 1000);
    return () => clearInterval(t);
  }, [otpVerified]);

  const fmt = s =>
    `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  // SOS screen starts the emergency session on the server (location, ride,
  // driver, vehicle, route and contacts are captured there) and keeps GPS live
  // Guardian Mode: when the trip starts, text her active guardians once from her own SIM
  useEffect(() => {
    if (!otpVerified || tripSmsDone !== false || !ride?._id) return;
    const guardians = (user?.guardianContacts || []).filter(c => c.isActive && c.phone);
    if (!guardians.length) return;
    setTripSmsDone(true);
    const d = driver || {};
    const loc = myLocationRef.current;
    const link = fullUrl(shareLink);
    const msg = [
      `🌸 ${user?.name || 'I'} started a Mehfooz Ride to ${ride?.dropoffLocation?.address || 'destination'}.`,
      d.name ? `Driver: ${d.name}${d.licensePlate || d.driverDetails?.licensePlate ? `, ${d.licensePlate || d.driverDetails?.licensePlate}` : ''}`: null,
      loc ? `Now at: https://maps.google.com/?q=${loc.latitude.toFixed(5)},${loc.longitude.toFixed(5)}` : null,
      // only if guardians can open it (not this computer's local/emulator address)
      link && !/\/\/(10\.0\.2\.2|localhost|127\.0\.0\.1)[:/]/.test(link) ? `Live: ${link}` : null,
    ].filter(Boolean).join('\n');
    sendSmsToContacts(guardians, msg).then(results => {
      rideAPI.guardianSms(ride._id, 'ride_started', results).catch(() => {});
      const sent = results.filter(r => r.status === 'sent').length;
      setGuardianBanner(sent
        ? `Your guardians (${sent}) were texted from your phone that your trip started.`
        : `Guardian SMS not sent: ${reasonText(results[0]?.reason)}. Use "Share trip".`);
      setTimeout(() => setGuardianBanner(null), 6000);
    });
  }, [otpVerified, tripSmsDone]);

  // Guardian Mode: send the live trip link from her own phone — over the
  // internet (WhatsApp) or any other app. No SMS balance needed.
  const tripMessage = () => {
    const d = driverInfo || {};
    const plate = d.licensePlate || d.driverDetails?.licensePlate;
    const car = [d.driverDetails?.vehicleColor, d.driverDetails?.vehicleMake, d.driverDetails?.vehicleModel].filter(Boolean).join(' ');
    return `🌸 I'm on a Mehfooz Ride to ${dropoff?.address || 'my destination'}`
      + (d.name ? ` with ${d.name}${car ? `, ${car}` : ''}${plate ? ` (${plate})` : ''}` : '')
      + `. Follow my trip live: ${fullUrl(shareLink)}`;
  };
  const shareTrip = () => {
    if (!shareLink) { Alert.alert('Link not ready', 'Please try again in a moment.'); return; }
    Share.share({ message: tripMessage() }).catch(() => {});
  };
  const shareWhatsApp = async () => {
    if (!shareLink) { Alert.alert('Link not ready', 'Please try again in a moment.'); return; }
    const text = encodeURIComponent(tripMessage());
    try { await Linking.openURL(`whatsapp://send?text=${text}`); }
    catch {
      try { await Linking.openURL(`https://wa.me/?text=${text}`); }
      catch { Alert.alert('WhatsApp not available', 'WhatsApp is not installed. Use "Share trip" to send the link another way.'); }
    }
  };
  const linkIsLocal = /\/\/(10\.0\.2\.2|localhost|127\.0\.0\.1)[:/]/.test(fullUrl(shareLink) || '');

  // Route deviation alert answers — recorded on the server; monitoring continues either way
  const answerDeviation = async (choice) => {
    setDeviationAlert(null);
    if (choice === 'sos') {
      rideAPI.respondToDeviation(ride._id, 'sos').catch(() => {});
      navigation.navigate('SOSScreen', { rideId: ride?._id });
      return;
    }
    if (choice === 'safe_drop') {
      rideAPI.respondToDeviation(ride._id, 'safe_drop').catch(() => {});
      navigation.navigate('SafePoints', { rideId: ride?._id, safeDropOff: true });
      return;
    }
    if (choice === 'review') {
      setReviewing(r => !r || true);
      setReviewKey(k => k + 1);
    }
    try {
      const res = await rideAPI.respondToDeviation(ride._id, choice);
      if (choice === 'report') {
        Alert.alert('🚩 Reported', 'The safety team has your report and the car\'s location. Route monitoring stays on. Use SOS if you feel unsafe.');
      } else if (choice === 'follow_route') {
        setGuardianBanner('Your driver has been asked to follow your chosen route. Monitoring stays on.');
        setTimeout(() => setGuardianBanner(null), 5000);
      } else if (choice === 'trust') {
        setGuardianBanner('Noted. You will still be alerted if the route changes again.');
        setTimeout(() => setGuardianBanner(null), 4000);
      }
      return res;
    } catch (e) {
      Alert.alert('Not saved', e.response?.data?.message || 'Could not reach the server. Use SOS if you feel unsafe.');
    }
  };

  const handleSOS = () => {
    Alert.alert('🆘 SOS EMERGENCY', 'Start an emergency session? Your contacts get your live location and the dialer opens for Police 15.', [
      { text: 'Cancel', style: 'cancel' },
      { text: '🆘 YES, SOS', style: 'destructive', onPress: () => navigation.navigate('SOSScreen', { rideId: ride?._id }) },
    ]);
  };

  // Map shows you and the driver; zooms to fit both once the driver's location arrives
  const mapCenter  = myLocation || { latitude: 31.5204, longitude: 74.3587 };
  const [dropLng, dropLat] = dropoff?.coordinates || [];
  const [pickLng, pickLat] = ride?.pickupLocation?.coordinates || [];
  // Route the passenger chose when booking ([lng, lat] on the server → [lat, lng] for the map)
  // Chosen route (pink) under the path actually driven (blue, red while off-route)
  const mapRoutes = [
    ...(plannedLine.length > 1 ? [{ id: 'planned', coordinates: plannedLine, color: C.rose, weight: 6, opacity: 0.55, dashed: ride?.preferredRoute?.source === 'straight_line' }] : []),
    ...(track.length > 1 ? [{ id: 'actual', coordinates: track, color: offRoute ? '#E74C3C' : '#2D7FF9', weight: 4, opacity: 0.9 }] : []),
  ];
  const mapMarkers = [
    ...(myLocation ? [{ id: 'me', ...myLocation, label: 'You', color: '#2D7FF9' }] : []),
    ...(pickLat != null && !otpVerified ? [{ id: 'pickup', latitude: pickLat, longitude: pickLng, label: 'Pickup', color: '#27AE60' }] : []),
    ...(dropLat != null ? [{ id: 'dropoff', latitude: dropLat, longitude: dropLng, label: safeRequest?.acknowledged ? `Safe drop-off: ${safeRequest.name}` : 'Destination', emoji: '🏁' }] : []),
    ...(driverLoc  ? [{ id: 'driver', ...driverLoc, label: driver?.name || 'Your Driver', emoji: '🚗' }] : []),
    ...safePoints.map(s => ({ id: `safe-${s._id}`, latitude: s.coordinates[1], longitude: s.coordinates[0], label: `⭐ ${s.name}`, emoji: '⭐' })),
  ];

  const d = driverInfo || {};
  const driverPhoto = d.photo || null;
  const avg = d.averageRating ?? d.rating;
  const driverRatingText = (d.totalRatings ?? 1) > 0 && avg ? Number(avg).toFixed(1) : 'New';
  const vehicleText = [d.driverDetails?.vehicleColor || d.vehicleColor, d.driverDetails?.vehicleMake, d.driverDetails?.vehicleModel].filter(Boolean).join(' ') || d.vehicle || '';
  const plateText = d.driverDetails?.licensePlate || d.licensePlate || '';

  return (
    <View style={styles.screen}>
      {/* Live Map */}
      <OSMMap
        style={styles.map}
        center={mapCenter}
        zoom={15}
        markers={mapMarkers}
        routes={mapRoutes}
        fitToContent={mapMarkers.length > 1 || mapRoutes.length > 0}
        fitKey={`${plannedLine.length}|${!!driverLoc}|${rideStatus}|${reviewKey}|${dropLat}`}
      />

      {/* ── FIXED OTP MODAL ─────────────────────────────────────────────────
          Passenger ONLY sees and shows this code.
          The driver enters it on THEIR screen.
          No manual entry field here — clear and simple.       ──────────── */}
      <Modal visible={showOtpModal && !otpVerified} transparent animationType="slide">
        <View style={styles.otpOverlay}>
          <View style={styles.otpCard}>
            {/* Header */}
            <View style={styles.otpHeaderBadge}>
              <Text style={styles.otpHeaderText}>🔐 SHOW THIS TO YOUR DRIVER</Text>
            </View>

            <Text style={styles.otpTitle}>Your Ride OTP</Text>
            <Text style={styles.otpDesc}>
              When your driver arrives, show them this 4-digit code.{'\n'}
              The driver will enter it on their phone to start the ride.
            </Text>

            {/* Big OTP digits */}
            <View style={styles.otpDigitsRow}>
              {(ride?.otp || '----').split('').map((d, i) => (
                <View key={i} style={styles.otpDigit}>
                  <Text style={styles.otpNum}>{d}</Text>
                </View>
              ))}
            </View>

            {/* How it works explanation */}
            <View style={styles.otpStepsBox}>
              <View style={styles.otpStep}>
                <View style={styles.otpStepNum}><Text style={styles.otpStepNumTxt}>1</Text></View>
                <Text style={styles.otpStepTxt}>Driver arrives at your location</Text>
              </View>
              <View style={styles.otpStep}>
                <View style={styles.otpStepNum}><Text style={styles.otpStepNumTxt}>2</Text></View>
                <Text style={styles.otpStepTxt}>Show your driver this OTP screen</Text>
              </View>
              <View style={styles.otpStep}>
                <View style={styles.otpStepNum}><Text style={styles.otpStepNumTxt}>3</Text></View>
                <Text style={styles.otpStepTxt}>Driver enters the code on their app → ride starts</Text>
              </View>
            </View>

            <Text style={styles.otpWarning}>⚠️ Never share this code with anyone other than your verified driver</Text>

            <TouchableOpacity onPress={() => setShowOtpModal(false)} style={styles.otpDismissBtn}>
              <Text style={styles.otpDismissTxt}>Waiting for driver to scan... (tap to minimise)</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Route deviation alert — four choices, monitoring is never switched off */}
      <Modal visible={!!deviationAlert} transparent animationType="fade" onRequestClose={() => setDeviationAlert(null)}>
        <View style={styles.otpOverlay}>
          <View style={styles.devCard}>
            <Text style={styles.devTitle}>⚠️ Route Deviation Detected!</Text>
            <Text style={styles.devMsg}>
              {deviationAlert?.again ? deviationAlert.message : 'The driver appears to be travelling on a different route than the planned route.'}
            </Text>
            {deviationAlert?.offRouteM != null && (
              <Text style={styles.devSub}>About {deviationAlert.offRouteM} m away from the planned (pink) route.</Text>
            )}
            {DEVIATION_OPTIONS.map(o => (
              <TouchableOpacity key={o.id} onPress={() => answerDeviation(o.id)} style={[styles.devBtn, { backgroundColor: o.bg }]}>
                <Text style={styles.devBtnTxt}>{o.label}</Text>
                <Text style={styles.devBtnHint}>{o.hint}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      </Modal>

      {/* Guardian Notification Banner */}
      {guardianBanner && (
        <View style={styles.guardianBanner}>
          <Text style={styles.guardianBannerText}>🛡️ {guardianBanner}</Text>
        </View>
      )}

      {/* Route monitoring status */}
      {offRoute && (
        <TouchableOpacity style={styles.deviationBanner} onPress={handleSOS}>
          <Text style={{ color: '#fff', fontWeight: '700', fontSize: 12 }}>
            ⚠️ Unusual route — driver is {offRoute.offRouteM != null ? `about ${offRoute.offRouteM} m ` : ''}off your chosen route · tap for SOS
          </Text>
        </TouchableOpacity>
      )}

      {/* Top Info Bar — status, driver, rating, vehicle */}
      <LinearGradient colors={[C.plum, C.rose]} style={styles.topBar}>
        {driverPhoto
          ? <Image source={authImage(driverPhoto)} style={styles.driverPhoto} />
          : <View style={[styles.driverPhoto, { alignItems: 'center', justifyContent: 'center' }]}><Text style={{ fontSize: 22 }}>👩</Text></View>}
        <View style={{ flex: 1, marginHorizontal: 10 }}>
          <Text style={styles.statusTitle}>{(STATUS_TEXT[rideStatus] || STATUS_TEXT.accepted).title}</Text>
          <Text style={styles.driverName} numberOfLines={1}>
            {driverInfo?.name || 'Your driver'} · ⭐ {driverRatingText}
          </Text>
          <Text style={styles.driverSub} numberOfLines={1}>
            {vehicleText || 'Vehicle'} · <Text style={{ fontWeight: '800', color: '#fff' }}>{plateText || '—'}</Text>
          </Text>
        </View>
        {otpVerified
          ? <Text style={styles.timer}>{fmt(rideTime)}</Text>
          : (
            <TouchableOpacity onPress={() => setShowOtpModal(true)} style={styles.showOtpBtn}>
              <Text style={{ color: C.rose, fontWeight: '700', fontSize: 12 }}>Show OTP 🔐</Text>
            </TouchableOpacity>
          )
        }
      </LinearGradient>

      {/* Live Fare Bar — only visible after OTP verified */}
      {otpVerified && (
        <View style={styles.fareBar}>
          <View style={{ alignItems: 'center' }}>
            <Text style={styles.fareText}>💰 {liveFare != null ? `Rs. ${liveFare}` : '—'}</Text>
            {!!ride?.pool && <Text style={{ fontSize: 9, color: C.rose }}>pooled share</Text>}
          </View>
          <Text style={styles.fareText}>📍 {distanceTravelled.toFixed(1)} km</Text>
          <Text style={styles.fareText}>⏱️ {fmt(rideTime)}</Text>
          <Text style={styles.fareText}>🧮 Live Fare</Text>
        </View>
      )}

      {/* Trip progress (from the server, measured along your chosen route) */}
      <View style={styles.progressBar}>
        {otpVerified ? (
          progress ? (
            <>
              <View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${Math.min(100, progress.progressPct || 0)}%` }]} /></View>
              <Text style={styles.progressText}>
                {progress.remainingKm} km to go · arriving in ~{progress.etaMin} min · {offRoute ? '⚠️ off route' : '✅ on your route'}
              </Text>
            </>
          ) : <Text style={styles.progressText}>Waiting for the driver's GPS…</Text>
        ) : (
          <Text style={styles.progressText}>
            {toPickup ? `🚗 Driver is ~${toPickup.distanceKm} km away · ~${toPickup.etaMin} min` : "Waiting for the driver's location…"}
          </Text>
        )}
      </View>

      {/* Route Bar */}
      <View style={styles.routeBar}>
        <Text style={styles.routeText} numberOfLines={1}>
          📍 {ride?.pickupLocation?.address || 'Pickup'} → 🏁 {ride?.dropoffLocation?.address || 'Dropoff'}
          {ride?.isPooled ? ' · 👯‍♀️ POOL' : ''}
        </Text>
        {!!routeLabel && <Text style={[styles.routeText, { color: C.rose, fontWeight: '800', marginTop: 2 }]}>🛣️ Your route: {routeLabel} (pink line)</Text>}
      </View>

      {/* Passenger-requested safe drop-off status */}
      {safeRequest && (
        <View style={[styles.safeBar, { borderColor: safeRequest.acknowledged ? C.success : '#E67E22' }]}>
          <Text style={styles.safeBarTxt}>
            🛡️ Safe drop-off: {safeRequest.name} — {safeRequest.acknowledged ? '✅ driver confirmed, new destination set' : '⏳ waiting for the driver to confirm'}
          </Text>
        </View>
      )}

      {/* Safety Action Buttons */}
      <View style={styles.actions}>
        {[
          { ico: '🆘',  lbl: 'SOS',       color: C.danger,  bg: C.dangerBg,  fn: handleSOS },
          { ico: '🤙',  lbl: 'Fake Call', color: '#D4376A', bg: '#FFE4EF',   fn: () => navigation.navigate('FakeCall') },
          { ico: '🛡️',  lbl: 'Safe Drop', color: C.info,    bg: C.infoBg,    fn: () => navigation.navigate('SafePoints', { rideId: ride?._id, safeDropOff: true }) },
          { ico: '💬', lbl: 'WhatsApp',  color: '#128C7E', bg: '#E7F8EE',   fn: shareWhatsApp },
          { ico: '📤', lbl: 'Share trip', color: C.plum,    bg: C.plumLight, fn: shareTrip },
        ].map(b => (
          <TouchableOpacity key={b.lbl} onPress={b.fn}
            style={[styles.actionBtn, { backgroundColor: b.bg }]}>
            <Text style={{ fontSize: 22 }}>{b.ico}</Text>
            <Text style={[styles.actionLbl, { color: b.color }]}>{b.lbl}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {linkIsLocal && (
        <Text style={styles.localNote}>Note: this server runs on a local computer, so the live link only opens on this network. Set PUBLIC_BASE_URL on the server for guardians anywhere.</Text>
      )}

      {/* Cancel before pickup — once started, the driver completes the ride */}
      {otpVerified ? (
        <View style={styles.endBtn}>
          <Text style={styles.endBtnText}>🏁 Your driver will end the ride at your destination</Text>
        </View>
      ) : (
        <TouchableOpacity onPress={() =>
          Alert.alert('Cancel Ride', 'Are you sure you want to cancel this ride?', [
            { text: 'Keep Ride', style: 'cancel' },
            { text: 'Yes, Cancel', style: 'destructive', onPress: async () => {
              try {
                await rideAPI.cancel(ride?._id, 'Cancelled by passenger before pickup');
                navigation.replace('PassengerHome');
              } catch (err) {
                Alert.alert('Could Not Cancel', err.response?.data?.message || 'Server error. Please try again.');
              }
            }},
          ])} style={styles.endBtn}>
          <Text style={styles.endBtnText}>✕ Cancel Ride</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}



const styles = StyleSheet.create({
  screen:              { flex: 1, backgroundColor: C.bg },
  map:                 { flex: 1 },
  topBar:              { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 14, paddingTop: 50 },
  statusTitle:         { color: '#fff', fontSize: 16, fontWeight: '900', marginBottom: 2 },
  driverPhoto:         { width: 46, height: 46, borderRadius: 23, backgroundColor: 'rgba(255,255,255,0.25)', borderWidth: 2, borderColor: '#fff' },
  devCard:             { backgroundColor: '#fff', borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: 20 },
  devTitle:            { fontSize: 19, fontWeight: '900', color: '#C0392B', textAlign: 'center', marginBottom: 6 },
  devMsg:              { fontSize: 13, color: C.text, textAlign: 'center', lineHeight: 19 },
  devSub:              { fontSize: 11, color: C.muted, textAlign: 'center', marginTop: 4, marginBottom: 6 },
  devBtn:              { borderRadius: 14, paddingVertical: 11, paddingHorizontal: 14, marginTop: 8 },
  devBtnTxt:           { color: '#fff', fontWeight: '800', fontSize: 14 },
  devBtnHint:          { color: 'rgba(255,255,255,0.9)', fontSize: 10, marginTop: 2 },
  safeBar:             { backgroundColor: '#fff', borderWidth: 1.5, borderRadius: 12, marginHorizontal: 12, marginTop: 8, padding: 9 },
  safeBarTxt:          { fontSize: 11, fontWeight: '700', color: C.text },
  localNote:           { fontSize: 9, color: C.muted, textAlign: 'center', marginHorizontal: 14 },
  driverName:          { color: '#fff', fontSize: 15, fontWeight: '800' },
  driverSub:           { color: 'rgba(255,255,255,0.7)', fontSize: 11, marginTop: 2 },
  timer:               { color: '#fff', fontSize: 20, fontWeight: '900' },
  showOtpBtn:          { backgroundColor: '#fff', borderRadius: 12, paddingHorizontal: 12, paddingVertical: 6 },
  fareBar:             { flexDirection: 'row', justifyContent: 'space-around', alignItems: 'center', backgroundColor: C.rosePale, padding: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  fareText:            { fontSize: 11, fontWeight: '700', color: C.rose },
  routeBar:            { backgroundColor: '#fff', padding: 12, borderBottomWidth: 1, borderBottomColor: C.border },
  routeText:           { fontSize: 12, color: C.muted },
  actions:             { flexDirection: 'row', padding: 12, gap: 8, backgroundColor: '#fff' },
  actionBtn:           { flex: 1, borderRadius: 14, padding: 10, alignItems: 'center' },
  actionLbl:           { fontSize: 10, fontWeight: '700', marginTop: 4 },
  endBtn:              { backgroundColor: C.rose, margin: 12, borderRadius: 16, padding: 16, alignItems: 'center' },
  endBtnText:          { color: '#fff', fontWeight: '800', fontSize: 15 },
  guardianBanner:      { position: 'absolute', top: 110, left: 14, right: 14, backgroundColor: '#27AE60', borderRadius: 14, padding: 12, zIndex: 10 },
  guardianBannerText:  { color: '#fff', fontSize: 12, fontWeight: '600', textAlign: 'center' },
  progressBar:   { backgroundColor: '#fff', paddingHorizontal: 14, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: C.border },
  progressTrack: { height: 6, borderRadius: 3, backgroundColor: C.border, overflow: 'hidden', marginBottom: 5 },
  progressFill:  { height: 6, borderRadius: 3, backgroundColor: C.success },
  progressText:  { fontSize: 11, color: C.text, fontWeight: '600' },
  deviationBanner:   { position: 'absolute', top: 110, left: 14, right: 14, backgroundColor: '#E74C3C', borderRadius: 14, padding: 12, zIndex: 10 },
  // ── OTP Modal (show-only — no entry field) ────────────────────────────────
  otpOverlay:          { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end' },
  otpCard:             { backgroundColor: '#fff', borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 24, alignItems: 'center' },
  otpHeaderBadge:      { backgroundColor: C.rose, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 6, marginBottom: 14 },
  otpHeaderText:       { color: '#fff', fontWeight: '800', fontSize: 12, letterSpacing: 0.5 },
  otpTitle:            { fontSize: 20, fontWeight: '800', color: C.text, marginBottom: 6, textAlign: 'center' },
  otpDesc:             { fontSize: 12, color: C.muted, textAlign: 'center', lineHeight: 18, marginBottom: 20 },
  otpDigitsRow:        { flexDirection: 'row', gap: 12, justifyContent: 'center', marginBottom: 24 },
  otpDigit:            { width: 60, height: 70, borderRadius: 16, backgroundColor: C.rose, alignItems: 'center', justifyContent: 'center', shadowColor: C.rose, shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.5, elevation: 8 },
  otpNum:              { color: '#fff', fontSize: 32, fontWeight: '900' },
  otpStepsBox:         { backgroundColor: C.rosePale, borderRadius: 16, padding: 14, width: '100%', marginBottom: 14, gap: 10 },
  otpStep:             { flexDirection: 'row', alignItems: 'center', gap: 10 },
  otpStepNum:          { width: 24, height: 24, borderRadius: 12, backgroundColor: C.rose, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  otpStepNumTxt:       { color: '#fff', fontWeight: '800', fontSize: 12 },
  otpStepTxt:          { flex: 1, fontSize: 12, color: C.text, lineHeight: 17 },
  otpWarning:          { fontSize: 11, color: C.muted, textAlign: 'center', marginBottom: 14 },
  otpDismissBtn:       { padding: 10 },
  otpDismissTxt:       { fontSize: 12, color: C.rose, fontWeight: '600', textAlign: 'center' },
  safeLocRow:          { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 14, backgroundColor: C.bg, marginBottom: 8, width: '100%' },
});