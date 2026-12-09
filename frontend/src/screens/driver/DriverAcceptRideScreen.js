// src/screens/driver/DriverAcceptRideScreen.js
// Driver ride flow:  Request (countdown) → Accept / Decline
//   → for each passenger (one, or up to 3 when pooled):
//      Navigate to pickup → Arrived → same-gender check → OTP → In progress → Complete
// The server offers/withdraws requests and tells passengers; this screen only
// shows what the server confirmed.

import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, ScrollView, StyleSheet,
  Alert, TextInput, ActivityIndicator, Modal, Linking, Vibration,
} from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import Geolocation from '@react-native-community/geolocation';
import { rideAPI } from '../../services/api';
import {
  emitDriverArrived, emitOTPVerified, emitRideCompleted, emitOTPFailed, emitDriverLocation,
  onIncomingRide, onRequestWithdrawn, onRideCancelled, onEvent,
} from '../../services/socket';
import OSMMap from '../../components/OSMMap';
import { C, GRAD } from '../../utils/theme';

const MOOD_LABEL = {
  talkative: '💬 Talkative — happy to chat',
  quiet:     '🤫 Quiet — little talk please',
  introvert: '🎧 Introvert — minimal conversation',
  friendly:  '😊 Friendly',
};
// Shown big on the request and the trip: what the passenger chose when booking
const MOOD_BADGE = {
  talkative: { text: 'TALKATIVE RIDE', bg: '#E8F5E9', color: '#2E7D32' },
  quiet:     { text: 'QUIET RIDE',     bg: '#E3F2FD', color: '#1565C0' },
  introvert: { text: 'QUIET RIDE · MINIMAL CONVERSATION', bg: '#EDE7F6', color: '#5E35B1' },
  friendly:  { text: 'FRIENDLY RIDE',  bg: '#FFF3E0', color: '#E65100' },
};
const MoodBadge = ({ mood }) => {
  const m = MOOD_BADGE[mood];
  return (
    <View style={[styles.moodBadge, { backgroundColor: m?.bg || C.border }]}>
      <Text style={[styles.moodBadgeTxt, { color: m?.color || C.muted }]}>Passenger Preference: {m?.text || 'NOT SPECIFIED'}</Text>
      {!!MOOD_LABEL[mood] && <Text style={[styles.moodBadgeSub, { color: m?.color || C.muted }]}>{MOOD_LABEL[mood]}</Text>}
    </View>
  );
};
// The route the passenger chose at booking ("Route 2 of 3 via Canal Road")
const ChosenRoute = ({ route, following }) => !route ? null : (
  <View style={styles.chosenRoute}>
    <Text style={styles.chosenRouteTxt}>🛣️ Passenger's route: {route.label}</Text>
    <Text style={styles.chosenRouteSub}>
      {route.distanceKm ? `${route.distanceKm} km · ~${route.durationMin} min · ` : ''}
      {following ? 'Navigation below follows this route.' : 'Please follow this route — she is alerted if you take another way.'}
    </Text>
  </View>
);
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`);
// How often the route is recalculated while driving, and after how far a move
const NAV_REFRESH_MS = 20000;
const NAV_MOVE_M = 150;
const metersBetween = (a, b) => {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude), dLng = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const STATUS_LABEL = {
  accepted:    { text: 'Go to pickup',  color: C.info },
  arrived:     { text: 'At pickup',     color: C.plum },
  in_progress: { text: 'On board',      color: C.success },
  completed:   { text: 'Dropped off',   color: C.success },
  cancelled:   { text: 'Cancelled',     color: C.muted },
};

const ACTIVE = ['accepted', 'arrived', 'in_progress'];
const errorMessage = (err) => err?.response?.data?.message || 'Server error. Check your connection and try again.';
const latLng = (c) => (Array.isArray(c) ? { latitude: c[1], longitude: c[0] } : null);
const fmt = s => `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;

export default function DriverAcceptRideScreen({ navigation, route }) {
  const initialOffer = route?.params?.rideData || route?.params?.rideRequest || {};
  // An unfinished trip reopened after the app restarted (from DriverHome)
  const resumed = (route?.params?.resume || []).map(s => ({ ...s, otpFailures: 0 }));
  const requestId = initialOffer?.rideId || resumed[0]?.rideId;

  const [phase,    setPhase]    = useState(resumed.length ? 'active' : 'incoming');   // incoming | active | done
  const [offer,    setOffer]    = useState(initialOffer);
  const [stops,    setStops]    = useState(resumed);      // one per passenger after accepting
  const [current,  setCurrent]  = useState((resumed.find(s => s.status === 'in_progress') || resumed[0])?.rideId || null);  // rideId of the passenger being handled
  const [otp,      setOtp]      = useState('');
  const [loading,  setLoading]  = useState(false);
  const [now,      setNow]      = useState(Date.now());
  const [genderCheckFor, setGenderCheckFor] = useState(null);
  const [myLoc,    setMyLoc]    = useState(null);
  const [safePts,  setSafePts]  = useState({});           // rideId → passenger's safe points
  const [safeReq,  setSafeReq]  = useState(null);         // { rideId, passengerName, point, route }
  const [nav,      setNav]      = useState(null);         // { target, distanceKm, durationMin, coordinates, steps }
  const [navErr,   setNavErr]   = useState(null);
  const [gpsErr,   setGpsErr]   = useState(null);
  const navFrom = useRef(null);                            // where the current route was calculated from
  const myLocRef = useRef(null);
  const closed = useRef(false);
  const accepting = useRef(false);

  const stop = stops.find(s => String(s.rideId) === String(current)) || null;
  const updateStop = (rideId, patch) =>
    setStops(list => list.map(s => (String(s.rideId) === String(rideId) ? { ...s, ...patch } : s)));

  const leave = (title, message) => {
    if (closed.current) return;
    closed.current = true;
    if (title) Alert.alert(title, message, [{ text: 'OK', onPress: () => navigation.replace('DriverHome') }]);
    else navigation.replace('DriverHome');
  };

  useEffect(() => { if (!requestId) navigation.replace('DriverHome'); }, []);

  // Clock for the request countdown and trip timers
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // While deciding: the request can change (pool grew/shrank) or be withdrawn
  useEffect(() => {
    if (phase !== 'incoming') return;
    const offs = [
      onIncomingRide(data => { if (String(data?.rideId) === String(requestId)) setOffer(data); }),
      onRequestWithdrawn(data => {
        if (String(data?.rideId) !== String(requestId)) return;
        if (accepting.current) return;   // our own accept is in progress — the server decides
        const why = data.reason === 'accepted_by_other_driver' ? 'Another driver accepted this ride.'
                  : data.reason === 'expired' ? 'This request expired.' : 'The passenger cancelled this request.';
        leave('Request No Longer Available', why);
      }),
    ];
    return () => offs.forEach(off => off && off());
  }, [phase]);

  const secondsLeft = offer?.expiresAt ? Math.max(0, Math.round((new Date(offer.expiresAt).getTime() - now) / 1000)) : null;
  useEffect(() => {
    if (phase === 'incoming' && secondsLeft === 0) leave('Request Expired', 'This ride request is no longer available.');
  }, [secondsLeft, phase]);

  // During the trip: a passenger may cancel before pickup
  useEffect(() => {
    if (phase !== 'active') return;
    const off = onRideCancelled(data => {
      const s = stops.find(x => String(x.rideId) === String(data?.rideId));
      if (!s) return;
      updateStop(data.rideId, { status: 'cancelled' });
      Alert.alert('Passenger Cancelled', `${s.passengerName} cancelled her ride.`);
    });
    return () => off && off();
  }, [phase, stops]);

  // Passenger safety: safe points, "take me to a safe point" requests, SOS
  useEffect(() => {
    if (phase !== 'active') return;
    const mine = (id) => stops.some(x => String(x.rideId) === String(id));
    const offs = [
      onEvent('ride:safe-points-updated', d => { if (mine(d?.rideId)) setSafePts(m => ({ ...m, [d.rideId]: d.safePoints || [] })); }),
      onEvent('ride:safe-point-requested', d => {
        if (!mine(d?.rideId)) return;
        setSafeReq(d);
        Vibration.vibrate([0, 400, 200, 400]);
      }),
      onEvent('ride:safe-point-request-cancelled', d => {
        if (!mine(d?.rideId)) return;
        setSafeReq(null);
        Alert.alert('Request withdrawn', 'The passenger cancelled her safe drop-off request. Continue to the original destination.');
      }),
      onEvent('ride:follow-route-request', d => {
        if (!mine(d?.rideId)) return;
        Vibration.vibrate([0, 500, 200, 500]);
        navFrom.current = null;                  // directions back onto her route
        Alert.alert("🛣️ Please follow the passenger's route", `${d.message}

The pink line on your map is her route. Navigation will guide you back to it.`);
      }),
      onEvent('ride:destination-changed', d => {
        if (!mine(d?.rideId) || !d.dropoffLocation) return;
        updateStop(d.rideId, {
          dropoffAddress: d.dropoffLocation.address, dropoffCoordinates: d.dropoffLocation.coordinates,
          ...(d.estimatedFare != null ? { fare: d.estimatedFare } : {}),
          ...(d.plannedRoute?.length > 1 ? { chosenRoute: { label: `Safe drop-off: ${d.point?.name || 'safe point'}`, coordinates: d.plannedRoute.map(([lng, lat]) => [lat, lng]) } } : {}),
        });
        navFrom.current = null;          // recalculate navigation to the new destination
      }),
      onEvent('sos:raised', d => {
        if (!mine(d?.rideId) || d.byRole !== 'passenger') return;
        const s = stops.find(x => String(x.rideId) === String(d.rideId));
        Alert.alert('🆘 Passenger raised SOS', ` pressed SOS. Her emergency contacts and the safety team can see the trip. Stop safely and follow her instructions or a safe-point request.`);
      }),
    ];
    return () => offs.forEach(off => off && off());
  }, [phase, stops]);

  const acknowledgeSafePoint = async () => {
    try { await rideAPI.ackSafePoint(safeReq.rideId); setSafeReq(r => r && { ...r, acknowledged: true }); }
    catch (e) { Alert.alert('Could not acknowledge', errorMessage(e)); }
  };
  const navigateTo = ([lng, lat]) => Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`).catch(() => {});
  const driverSOS = () => Alert.alert('🆘 SOS', 'Start an emergency session? Your contacts get your live location and the dialer opens for Police 15.', [
    { text: 'Cancel', style: 'cancel' },
    { text: '🆘 YES, SOS', style: 'destructive', onPress: () => navigation.navigate('SOSScreen', { rideId: current || stops[0]?.rideId }) },
  ]);

  // Live location for every active passenger's ride (several when pooled)
  const activeIds = useMemo(() => stops.filter(s => ACTIVE.includes(s.status)).map(s => s.rideId), [stops]);
  useEffect(() => {
    const send = () => Geolocation.getCurrentPosition(
      pos => {
        const c = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
        setMyLoc(c); myLocRef.current = c; setGpsErr(null);
        emitDriverLocation([c.longitude, c.latitude], activeIds, pos.coords.accuracy);
      },
      (e) => setGpsErr(e?.code === 1
        ? 'Location permission is off — the passenger cannot see you and navigation is unavailable.'
        : 'GPS signal not found — your position is not being shared. Check that Location is on.'),
      { enableHighAccuracy: true, timeout: 5000, maximumAge: 10000 }
    );
    send();
    const interval = setInterval(send, 5000);
    return () => clearInterval(interval);
  }, [activeIds.join(',')]);

  // ── Navigation: road route + turn-by-turn from the server ────────────────
  // To the pickup before the trip, to the destination once she is on board.
  // Recalculated every 20 s and whenever the car has moved 150 m.
  const navTarget = stop && ACTIVE.includes(stop.status) ? `${stop.rideId}|${stop.status === 'in_progress' ? 'drop' : 'pick'}` : null;
  const loadNav = async () => {
    if (!stop || !ACTIVE.includes(stop.status)) { setNav(null); return; }
    const here = myLocRef.current;
    try {
      const res = await rideAPI.navigation(stop.rideId, here);
      navFrom.current = here || { latitude: res.from?.[0], longitude: res.from?.[1] };
      setNav(res); setNavErr(null);
    } catch (e) {
      setNavErr(e.response?.data?.message || 'Directions unavailable — check your connection.');
    }
  };
  useEffect(() => {
    if (phase !== 'active' || !navTarget) { setNav(null); return; }
    setNav(null); navFrom.current = null;
    loadNav();
    const t = setInterval(loadNav, NAV_REFRESH_MS);
    return () => clearInterval(t);
  }, [phase, navTarget]);
  useEffect(() => {
    if (!navTarget || !myLoc) return;
    if (!navFrom.current || metersBetween(navFrom.current, myLoc) > NAV_MOVE_M) loadNav();
  }, [myLoc, navTarget]);

  // All passengers finished → summary
  useEffect(() => {
    if (phase === 'active' && stops.length && stops.every(s => !ACTIVE.includes(s.status))) setPhase('done');
  }, [stops, phase]);

  // Next passenger to handle: someone on board first, then pickups in order
  useEffect(() => {
    if (phase !== 'active') return;
    if (stop && ACTIVE.includes(stop.status)) return;
    const next = stops.find(s => s.status === 'in_progress') || stops.find(s => ACTIVE.includes(s.status));
    if (next) { setCurrent(next.rideId); setOtp(''); }
  }, [stops, phase]);

  // ── Actions ──────────────────────────────────────────────────────────────
  const handleAccept = async () => {
    setLoading(true);
    accepting.current = true;
    try {
      const res = await rideAPI.accept(requestId);
      const list = (res.stops || [res.ride]).map(s => ({ ...s, status: s.status || 'accepted', otpFailures: 0 }));
      setStops(list);
      setCurrent(list[0]?.rideId);
      setPhase('active');
    } catch (err) {
      leave('Could Not Accept', errorMessage(err));
    }
    accepting.current = false;
    setLoading(false);
  };

  const handleDecline = async () => {
    try { await rideAPI.decline(requestId); } catch { /* already gone — nothing to undo */ }
    leave();
  };

  const handleArrived = async () => {
    setLoading(true);
    try {
      await rideAPI.arrived(stop.rideId);
      emitDriverArrived(stop.rideId);
      updateStop(stop.rideId, { status: 'arrived' });
      setTimeout(() => setGenderCheckFor(stop.rideId), 400);
    } catch (err) {
      Alert.alert('Error', errorMessage(err));
    }
    setLoading(false);
  };

  const handleGenderConfirm = (confirmed) => {
    const rideId = genderCheckFor;
    const s = stops.find(x => String(x.rideId) === String(rideId));
    setGenderCheckFor(null);
    if (confirmed || !s) return;      // confirmed female → proceed to OTP
    Alert.alert(
      '🚫 Gender Mismatch',
      `You have confirmed that ${s.passengerName} does NOT appear to be female.\n\nHer ride will be cancelled for safety and reviewed by the safety team.`,
      [{
        text: 'Cancel Her Ride', style: 'destructive',
        onPress: async () => {
          try {
            await rideAPI.cancel(rideId, 'Gender identity mismatch — passenger did not appear to be female');
            updateStop(rideId, { status: 'cancelled' });
            Alert.alert('Ride Cancelled', 'The safety team has been notified.');
          } catch (err) {
            Alert.alert('Could Not Cancel', errorMessage(err));
          }
        },
      }]
    );
  };

  const handleVerifyOTP = async () => {
    if (!/^\d{4}$/.test(otp)) {
      Alert.alert('Invalid OTP', "Enter the 4-digit code shown on the passenger's phone."); return;
    }
    setLoading(true);
    try {
      await rideAPI.verifyOTP(stop.rideId, otp);
      emitOTPVerified(stop.rideId);
      updateStop(stop.rideId, { status: 'in_progress', startedAt: Date.now() });
      setOtp('');
    } catch (err) {
      const data = err?.response?.data;
      if (!data) {
        // Network problem — the OTP was NOT verified, so the ride must not start
        Alert.alert('Connection Error', 'Could not reach the server. The ride has not started — please try again.');
      } else {
        updateStop(stop.rideId, { otpFailures: data.failureCount || stop.otpFailures });
        emitOTPFailed(stop.rideId);
        if (data.rideCancelled) {
          updateStop(stop.rideId, { status: 'cancelled' });
          Alert.alert('🚨 Ride Cancelled', data.message);
        } else {
          Alert.alert('Wrong OTP', data.message || 'Ask the passenger for the correct code.');
        }
      }
      setOtp('');
    }
    setLoading(false);
  };

  const handleComplete = () => {
    Alert.alert('Complete Ride?', `Confirm you have dropped off ${stop.passengerName} safely.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Complete 🏁', onPress: async () => {
          setLoading(true);
          try {
            const res = await rideAPI.complete(stop.rideId);
            updateStop(stop.rideId, {
              status: 'completed',
              finalFare: res.ride?.actualFare,
              billedKm: res.ride?.distanceKm,
              distanceSource: res.ride?.distanceSource,
              minutes: res.ride?.durationMinutes,
              settlement: res.ride?.settlement,
            });
            emitRideCompleted(stop.rideId);
          } catch (err) {
            Alert.alert('Could Not Complete', errorMessage(err));
          }
          setLoading(false);
        },
      },
    ]);
  };

  const callPassenger = (phone) => phone && Linking.openURL(`tel:${phone}`).catch(() => {});

  // ── Map ──────────────────────────────────────────────────────────────────
  const shown = phase === 'incoming' ? (offer?.stops || [offer]) : stops.filter(s => s.status !== 'cancelled');
  const markers = [
    ...(myLoc ? [{ id: 'me', ...myLoc, emoji: '🚗', label: 'You' }] : []),
    ...shown.flatMap((s, i) => {
      const p = latLng(s.pickupCoordinates), d = latLng(s.dropoffCoordinates);
      const done = s.status === 'completed';
      return [
        ...(p && !['in_progress', 'completed'].includes(s.status) ? [{ id: `p${i}`, ...p, color: C.success, label: `Pickup ${i + 1}: ${s.passengerName}` }] : []),
        ...(d && !done ? [{ id: `d${i}`, ...d, color: C.rose, label: `Drop-off ${i + 1}: ${s.passengerName}` }] : []),
      ];
    }),
    ...Object.values(safePts).flat().map(sp => ({ id: `safe-${sp._id}`, latitude: sp.coordinates[1], longitude: sp.coordinates[0], emoji: '⭐', label: `Safe point: ${sp.name}` })),
  ];
  const chosenLines = shown.filter(s => s.chosenRoute?.coordinates?.length > 1 && s.status !== 'completed')
    .map((s, i) => ({ id: `chosen-${i}`, coordinates: s.chosenRoute.coordinates, color: C.rose, weight: 7, opacity: 0.45 }));
  const mapRoutes = [
    ...chosenLines,
    ...(nav?.coordinates?.length > 1 ? [{ id: 'nav', coordinates: nav.coordinates, color: nav.target === 'pickup' ? '#2D7FF9' : C.rose, weight: 6, opacity: 0.85, dashed: nav.source === 'straight_line' }] : []),
    ...(safeReq?.route?.coordinates && !safeReq.acknowledged ? [{ id: 'to-safe', coordinates: safeReq.route.coordinates, color: C.success, weight: 5 }] : []),
  ];
  const mapFitKey = `${phase}|${shown.map(s => s.status).join(',')}|${safeReq?.point?._id || ''}|${nav?.target || ''}|${stop?.dropoffAddress || ''}`;

  // ── Done ─────────────────────────────────────────────────────────────────
  if (phase === 'done') {
    const completed = stops.filter(s => s.status === 'completed');
    const total = completed.reduce((n, s) => n + (s.finalFare || 0), 0);
    const earned = completed.reduce((n, s) => n + (s.settlement?.driverEarning ?? s.finalFare ?? 0), 0);
    const collect = async (s, status) => {
      try {
        const res = await rideAPI.confirmPayment(s.rideId, status);
        updateStop(s.rideId, { settlement: res.settlement });
      } catch (e) { Alert.alert('Not saved', errorMessage(e)); }
    };
    return (
      <LinearGradient colors={GRAD.success} style={styles.doneScreen}>
        <Text style={{ fontSize: 80, marginBottom: 16 }}>🌸</Text>
        <Text style={styles.doneTitle}>{completed.length ? 'Trip Completed!' : 'Trip Ended'}</Text>
        <Text style={styles.doneSub}>{completed.length ? 'Great job! You drove safely.' : 'No passengers were dropped off.'}</Text>
        <View style={styles.doneCard}>
          {stops.map(s => (
            <View key={s.rideId} style={styles.doneRow}>
              <Text style={styles.doneLbl} numberOfLines={1}>{s.passengerName}{s.status === 'cancelled' ? ' (cancelled)' : ''}</Text>
              <View style={{ alignItems: 'flex-end' }}>
                <Text style={styles.doneVal}>
                  {s.status === 'completed' ? `Rs ${s.finalFare} · ${s.billedKm} km${s.distanceSource === 'gps' ? ' (GPS)' : ''}` : '—'}
                </Text>
                {s.status === 'completed' && s.settlement?.status === 'due' && (
                  <View style={{ flexDirection: 'row', gap: 6, marginTop: 4 }}>
                    <TouchableOpacity onPress={() => collect(s, 'collected')} style={styles.cashBtn}><Text style={styles.cashBtnText}>💵 Cash received</Text></TouchableOpacity>
                    <TouchableOpacity onPress={() => collect(s, 'disputed')} style={[styles.cashBtn, { backgroundColor: '#999' }]}><Text style={styles.cashBtnText}>Not paid</Text></TouchableOpacity>
                  </View>
                )}
                {s.settlement?.status === 'collected' && <Text style={[styles.doneLbl, { fontSize: 11 }]}>✅ cash received</Text>}
                {s.settlement?.status === 'disputed' && <Text style={[styles.doneLbl, { fontSize: 11 }]}>⚠️ reported as not paid</Text>}
              </View>
            </View>
          ))}
          <View style={styles.doneRow}>
            <Text style={styles.doneLbl}>Passengers pay</Text>
            <Text style={styles.doneVal}>Rs {total}</Text>
          </View>
          <View style={styles.doneRow}>
            <Text style={styles.doneLbl}>Your earning (after commission)</Text>
            <Text style={[styles.doneVal, { fontSize: 20, fontWeight: '800' }]}>Rs {earned}</Text>
          </View>
        </View>
        <TouchableOpacity onPress={() => navigation.replace('DriverHome')} style={styles.homeBtn}>
          <Text style={{ color: C.rose, fontWeight: '800', fontSize: 15 }}>Back to Dashboard 🏠</Text>
        </TouchableOpacity>
      </LinearGradient>
    );
  }

  const genderStop = stops.find(s => String(s.rideId) === String(genderCheckFor));
  const onBoard = stop?.startedAt ? Math.max(0, Math.round((now - stop.startedAt) / 1000)) : 0;

  return (
    <View style={styles.screen}>
      {/* ── Same-Gender Verification Modal ─────────────────────────────────── */}
      <Modal visible={!!genderCheckFor} transparent animationType="slide" onRequestClose={() => setGenderCheckFor(null)}>
        <View style={styles.modalOverlay}>
          <View style={styles.genderModal}>
            <Text style={{ fontSize: 40, marginBottom: 10 }}>🔍</Text>
            <Text style={styles.genderModalTitle}>Same-Gender Verification</Text>
            <Text style={styles.genderModalDesc}>
              Before proceeding, confirm the passenger is female.{'\n\n'}
              Mehfooz Ride is a women-only platform. Check that the passenger matches her registered profile.
            </Text>
            <View style={styles.genderModalDetails}>
              <Text style={styles.genderDetailLabel}>Expected Passenger:</Text>
              <Text style={styles.genderDetailValue}>{genderStop?.passengerName || 'Passenger'}</Text>
              <Text style={styles.genderDetailLabel}>Platform Policy:</Text>
              <Text style={styles.genderDetailValue}>Female passengers only</Text>
            </View>
            <Text style={styles.genderQuestion}>Does the passenger appear to be female?</Text>
            <View style={{ flexDirection: 'row', gap: 12, marginTop: 12 }}>
              <TouchableOpacity style={[styles.genderBtn, { backgroundColor: '#27AE60' }]} onPress={() => handleGenderConfirm(true)}>
                <Text style={styles.genderBtnText}>✅ Yes, Female</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.genderBtn, { backgroundColor: '#E74C3C' }]} onPress={() => handleGenderConfirm(false)}>
                <Text style={styles.genderBtnText}>❌ Mismatch</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Header */}
      <LinearGradient colors={GRAD.primary} style={styles.header}>
        <View style={styles.headerRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.headerSub}>{phase === 'incoming' ? 'New ride request' : 'Active trip'}</Text>
            <Text style={styles.headerTitle}>
              {phase === 'incoming'
                ? (offer?.isPooled ? `👯‍♀️ Pooled ride · ${offer.passengers} passengers` : '🔔 Ride request')
                : stop ? `${STATUS_LABEL[stop.status]?.text || ''} · ${stop.passengerName}` : 'Trip'}
            </Text>
          </View>
          {phase === 'incoming' && secondsLeft != null && (
            <View style={styles.timerBadge}><Text style={styles.timerText}>⏳ {fmt(secondsLeft)}</Text></View>
          )}
          {phase === 'active' && (
            <TouchableOpacity onPress={driverSOS} style={styles.sosBtn}><Text style={styles.sosText}>🆘 SOS</Text></TouchableOpacity>
          )}
          {phase === 'active' && stop?.status === 'in_progress' && (
            <View style={styles.timerBadge}><Text style={styles.timerText}>{fmt(onBoard)}</Text></View>
          )}
        </View>
      </LinearGradient>

      <ScrollView showsVerticalScrollIndicator={false}>
        <OSMMap style={styles.map} center={myLoc || latLng(shown[0]?.pickupCoordinates)} zoom={14}
          markers={markers} routes={mapRoutes} fitToContent={markers.length > 1} fitKey={mapFitKey} />

        {!!gpsErr && phase === 'active' && <View style={styles.gpsErr}><Text style={styles.gpsErrTxt}>📡 {gpsErr}</Text></View>}

        {/* Turn-by-turn navigation */}
        {phase === 'active' && stop && ACTIVE.includes(stop.status) && (
          <View style={styles.navCard}>
            <Text style={styles.navHead}>
              🧭 {nav?.target === 'dropoff' ? (nav?.followsChosenRoute ? `To destination along ${nav.routeLabel}` : 'To destination') : 'To pickup'}
              {nav ? ` · ${nav.distanceKm} km · ~${nav.durationMin} min` : ''}
            </Text>
            {nav?.steps?.length > 0 ? (
              <>
                <Text style={styles.navNext}>{nav.steps[0].instruction}{nav.steps[0].distanceM ? ` — ${fmtDist(nav.steps[0].distanceM)}` : ''}</Text>
                {nav.steps.slice(1, 4).map((st, i) => (
                  <Text key={i} style={styles.navStep}>then {st.instruction.charAt(0).toLowerCase() + st.instruction.slice(1)}{st.distanceM ? ` (${fmtDist(st.distanceM)})` : ''}</Text>
                ))}
              </>
            ) : (
              <Text style={styles.navStep}>{navErr || nav?.warning || (nav ? '' : 'Calculating route…')}</Text>
            )}
            {!!nav?.warning && nav.steps?.length > 0 && <Text style={styles.navStep}>{nav.warning}</Text>}
          </View>
        )}

        {/* Passenger asked to be taken to a safe point */}
        {safeReq && (
          <View style={styles.safeReq}>
            <Text style={styles.safeReqTitle}>🛡️ {safeReq.passengerName} asked to go to a safe point</Text>
            <Text style={styles.safeReqName}>{safeReq.point.name}</Text>
            {!!safeReq.point.address && <Text style={styles.safeReqSub} numberOfLines={2}>{safeReq.point.address}</Text>}
            <Text style={styles.safeReqSub}>
              {safeReq.route ? `Route: ${safeReq.route.distanceKm} km${safeReq.route.durationMin ? ` · ~${safeReq.route.durationMin} min` : ''} (green line on the map)` : 'Route not available — use navigation'}
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              {!safeReq.acknowledged
                ? <TouchableOpacity onPress={acknowledgeSafePoint} style={[styles.safeReqBtn, { backgroundColor: C.success }]}><Text style={styles.actionBtnText}>✓ Confirm & go there</Text></TouchableOpacity>
                : <Text style={{ color: C.success, fontWeight: '700', alignSelf: 'center' }}>✓ Confirmed — now your destination</Text>}
              <TouchableOpacity onPress={() => navigateTo(safeReq.point.coordinates)} style={[styles.safeReqBtn, { backgroundColor: C.info }]}><Text style={styles.actionBtnText}>🧭 Navigate</Text></TouchableOpacity>
            </View>
          </View>
        )}

        {/* ── Request: review, accept or decline ─────────────────────────── */}
        {phase === 'incoming' && (
          <>
            {(offer?.stops || [offer]).map((s, i) => (
              <View key={String(s.rideId || i)} style={styles.paxCard}>
                <View style={styles.paxRow}>
                  <View style={styles.paxAvatar}><Text style={{ fontSize: 26 }}>👩</Text></View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.paxName}>{s.passengerName || 'Passenger'}{offer?.isPooled ? ` · stop ${i + 1}` : ''}</Text>
                    {s.passengerRating ? <Text style={styles.paxMood}>⭐ {Number(s.passengerRating).toFixed(1)}</Text> : null}
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={styles.fareAmt}>Rs {s.fare}</Text>
                    <Text style={styles.fareDist}>{s.distanceKm} km · ~{s.durationMin} min</Text>
                  </View>
                </View>
                <MoodBadge mood={s.moodPreference} />
                <ChosenRoute route={s.chosenRoute} />
                <View style={styles.routeBox}>
                  <View style={styles.routeRow}><View style={[styles.dot, { backgroundColor: C.success }]} /><Text style={styles.routeText} numberOfLines={2}>{s.pickupAddress}</Text></View>
                  <View style={styles.routeLine} />
                  <View style={styles.routeRow}><View style={[styles.dot, { backgroundColor: C.rose }]} /><Text style={styles.routeText} numberOfLines={2}>{s.dropoffAddress}</Text></View>
                </View>
              </View>
            ))}
            <View style={styles.actionBox}>
              <Text style={styles.actionTitle}>
                {offer?.isPooled ? `Total for ${offer.passengers} passengers: Rs ${offer.totalFare}` : `Fare: Rs ${offer?.fare}`}
              </Text>
              <Text style={styles.actionDesc}>
                {offer?.driverDistanceKm != null ? `Pickup is about ${offer.driverDistanceKm} km from you. ` : ''}
                {offer?.isPooled ? 'Accepting takes every passenger in this pool. ' : ''}Estimated fare — the final fare uses the actual trip.
              </Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity onPress={handleDecline} style={[styles.actionBtn, { flex: 1, backgroundColor: C.muted }]} disabled={loading}>
                  <Text style={styles.actionBtnText}>Decline</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={handleAccept} style={[styles.actionBtn, { flex: 2, backgroundColor: C.success }]} disabled={loading}>
                  {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.actionBtnText}>✓ Accept{offer?.isPooled ? ' Pool' : ' Ride'}</Text>}
                </TouchableOpacity>
              </View>
            </View>
          </>
        )}

        {/* ── Active trip ────────────────────────────────────────────────── */}
        {phase === 'active' && (
          <>
            {/* Passenger list (several when pooled) */}
            {stops.length > 1 && (
              <View style={styles.stopTabs}>
                {stops.map((s, i) => (
                  <TouchableOpacity key={s.rideId} onPress={() => { setCurrent(s.rideId); setOtp(''); }}
                    style={[styles.stopTab, String(s.rideId) === String(current) && styles.stopTabActive]}>
                    <Text style={styles.stopTabName} numberOfLines={1}>{i + 1}. {s.passengerName}</Text>
                    <Text style={[styles.stopTabStatus, { color: STATUS_LABEL[s.status]?.color }]}>{STATUS_LABEL[s.status]?.text}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}

            {stop && (
              <View style={styles.paxCard}>
                <View style={styles.paxRow}>
                  <View style={styles.paxAvatar}><Text style={{ fontSize: 26 }}>👩</Text></View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.paxName}>{stop.passengerName}</Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={styles.fareAmt}>Rs {stop.finalFare ?? stop.fare}</Text>
                    {!!stop.passengerPhone && ACTIVE.includes(stop.status) && (
                      <TouchableOpacity onPress={() => callPassenger(stop.passengerPhone)}><Text style={styles.callLink}>📞 Call</Text></TouchableOpacity>
                    )}
                  </View>
                </View>
                <MoodBadge mood={stop.moodPreference} />
                <ChosenRoute route={stop.chosenRoute} following={stop.status === 'in_progress' && nav?.followsChosenRoute} />
                <View style={styles.routeBox}>
                  <View style={styles.routeRow}><View style={[styles.dot, { backgroundColor: C.success }]} /><Text style={styles.routeText} numberOfLines={2}>{stop.pickupAddress}</Text></View>
                  <View style={styles.routeLine} />
                  <View style={styles.routeRow}><View style={[styles.dot, { backgroundColor: C.rose }]} /><Text style={styles.routeText} numberOfLines={2}>{stop.dropoffAddress}</Text></View>
                </View>
              </View>
            )}

            {stop?.status === 'accepted' && (
              <View style={styles.actionBox}>
                <Text style={styles.actionTitle}>📍 Drive to {stop.passengerName}'s pickup</Text>
                <Text style={styles.actionDesc}>When you reach her, tap below. You'll then confirm she is female and enter her OTP.</Text>
                {Array.isArray(stop.pickupCoordinates) && (
                  <TouchableOpacity onPress={() => navigateTo(stop.pickupCoordinates)} style={[styles.actionBtn, styles.navBtn]}>
                    <Text style={[styles.actionBtnText, { color: C.info }]}>🧭 Navigate to pickup</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity onPress={handleArrived} style={[styles.actionBtn, { backgroundColor: C.info }]} disabled={loading}>
                  {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.actionBtnText}>✓ I've Arrived at Pickup</Text>}
                </TouchableOpacity>
              </View>
            )}

            {stop?.status === 'arrived' && (
              <View style={styles.actionBox}>
                {stop.otpFailures > 0 && (
                  <View style={[styles.warningBanner, { backgroundColor: stop.otpFailures >= 2 ? '#FDEDEC' : '#FEF9E7' }]}>
                    <Text style={{ fontSize: 14, fontWeight: '700', color: stop.otpFailures >= 2 ? '#C0392B' : '#F39C12' }}>
                      ⚠️ Wrong OTP: {stop.otpFailures}/3 attempt(s)
                    </Text>
                    <Text style={{ fontSize: 11, color: C.muted, marginTop: 3 }}>
                      {stop.otpFailures >= 2 ? 'ONE more failure will cancel this ride and report it to the safety team' : 'Please check the code with the passenger'}
                    </Text>
                  </View>
                )}
                <Text style={styles.actionTitle}>🔐 Enter {stop.passengerName}'s OTP</Text>
                <Text style={styles.actionDesc}>Ask her to show the 4-digit code on her phone. The ride starts only if it matches.</Text>
                <View style={styles.otpRow}>
                  <TextInput value={otp} onChangeText={v => setOtp(v.replace(/\D/g, '').slice(0, 4))}
                    placeholder="4-digit OTP" keyboardType="number-pad" maxLength={4}
                    style={styles.otpInput} placeholderTextColor={C.muted} />
                  <TouchableOpacity onPress={handleVerifyOTP} style={[styles.otpBtn, { backgroundColor: C.plum }]} disabled={loading}>
                    {loading ? <ActivityIndicator color="#fff" size="small" /> : <Text style={{ color: '#fff', fontWeight: '700', fontSize: 14 }}>Verify →</Text>}
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {stop?.status === 'in_progress' && (
              <View style={styles.actionBox}>
                <View style={styles.inProgressBanner}>
                  <Text style={{ fontSize: 22 }}>🚗</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: C.success }}>{stop.passengerName} is on board</Text>
                    <Text style={{ fontSize: 11, color: C.muted, marginTop: 2 }}>OTP confirmed — drive safely to her drop-off</Text>
                  </View>
                </View>
                <Text style={styles.actionDesc}>Tap when she has been dropped off safely. The final fare is calculated from the actual trip.</Text>
                {Array.isArray(stop.dropoffCoordinates) && (
                  <TouchableOpacity onPress={() => navigateTo(stop.dropoffCoordinates)} style={[styles.actionBtn, styles.navBtn]}>
                    <Text style={[styles.actionBtnText, { color: C.info }]}>🧭 Navigate to drop-off</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity onPress={handleComplete} style={[styles.actionBtn, { backgroundColor: C.rose }]} disabled={loading}>
                  {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.actionBtnText}>🏁 Complete {stop.passengerName}'s Ride</Text>}
                </TouchableOpacity>
              </View>
            )}
          </>
        )}

        <View style={{ height: 40 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  chosenRoute:      { backgroundColor: '#FCE4EC', borderRadius: 12, paddingVertical: 8, paddingHorizontal: 12, marginTop: 8, borderLeftWidth: 4, borderLeftColor: C.rose },
  chosenRouteTxt:   { fontSize: 13, fontWeight: '900', color: C.rose },
  chosenRouteSub:   { fontSize: 11, color: C.text, marginTop: 2 },
  moodBadge:        { borderRadius: 12, paddingVertical: 8, paddingHorizontal: 12, marginTop: 10 },
  moodBadgeTxt:     { fontSize: 13, fontWeight: '900', letterSpacing: 0.3 },
  moodBadgeSub:     { fontSize: 11, marginTop: 2, fontWeight: '600' },
  navCard:          { backgroundColor: '#fff', marginHorizontal: 12, marginTop: 10, borderRadius: 14, padding: 12, borderLeftWidth: 5, borderLeftColor: '#2D7FF9' },
  navHead:          { fontSize: 12, fontWeight: '800', color: C.muted },
  navNext:          { fontSize: 16, fontWeight: '900', color: C.text, marginTop: 4 },
  navStep:          { fontSize: 12, color: C.muted, marginTop: 3 },
  gpsErr:           { backgroundColor: '#FDEDEC', marginHorizontal: 12, marginTop: 10, borderRadius: 12, padding: 10 },
  gpsErrTxt:        { color: '#C0392B', fontSize: 12, fontWeight: '700' },
  navBtn:       { backgroundColor: '#fff', borderWidth: 1.5, borderColor: C.info, marginBottom: 8 },
  cashBtn:      { backgroundColor: C.success, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 5 },
  cashBtnText:  { color: '#fff', fontSize: 10, fontWeight: '800' },
  sosBtn:       { backgroundColor: '#E53935', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 6, marginRight: 8 },
  sosText:      { color: '#fff', fontWeight: '900', fontSize: 12 },
  safeReq:      { backgroundColor: '#fff', margin: 14, marginBottom: 0, borderRadius: 16, padding: 14, borderWidth: 2, borderColor: C.success },
  safeReqTitle: { fontSize: 12, fontWeight: '800', color: C.success },
  safeReqName:  { fontSize: 15, fontWeight: '800', color: C.text, marginTop: 4 },
  safeReqSub:   { fontSize: 11, color: C.muted, marginTop: 3 },
  safeReqBtn:   { flex: 1, borderRadius: 12, paddingVertical: 10, alignItems: 'center' },
  screen:           { flex: 1, backgroundColor: C.bg },
  header:           { padding: 20, paddingBottom: 16 },
  headerRow:        { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 },
  headerSub:        { color: 'rgba(255,255,255,0.65)', fontSize: 12 },
  headerTitle:      { color: '#fff', fontSize: 18, fontWeight: '800', marginTop: 2 },
  timerBadge:       { backgroundColor: 'rgba(255,255,255,0.2)', borderRadius: 12, paddingHorizontal: 14, paddingVertical: 8 },
  progressRow:      { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  stepDot:          { width: 12, height: 12, borderRadius: 6 },
  stepLine:         { flex: 1, height: 2, marginHorizontal: 4 },
  progressLabels:   { flexDirection: 'row', justifyContent: 'space-between' },
  progressLbl:      { color: 'rgba(255,255,255,0.65)', fontSize: 10 },
  mapArea:          { height: 180, backgroundColor: '#FBF0F7', alignItems: 'center', justifyContent: 'center', position: 'relative' },
  destBanner:       { position: 'absolute', bottom: 10, backgroundColor: C.info, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 8 },
  paxCard:          { backgroundColor: C.white, margin: 14, borderRadius: 20, padding: 16, borderWidth: 1, borderColor: C.border },
  paxRow:           { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14 },
  paxAvatar:        { width: 52, height: 52, borderRadius: 26, backgroundColor: C.rosePale, alignItems: 'center', justifyContent: 'center' },
  paxName:          { fontSize: 15, fontWeight: '800', color: C.text },
  paxRideType:     { fontSize: 10, color: C.info, fontWeight: 700, marginTop: 2 },
  paxMood:          { fontSize: 11, color: C.muted, marginTop: 3 },
  poolBadge:        { backgroundColor: C.rosePale, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 3, marginTop: 4, alignSelf: 'flex-start' },
  fareAmt:          { fontSize: 16, fontWeight: '800', color: C.rose },
  fareDist:         { fontSize: 11, color: C.muted },
  routeBox:         { backgroundColor: C.bg, borderRadius: 12, padding: 12 },
  routeRow:         { flexDirection: 'row', alignItems: 'center', gap: 10 },
  dot:              { width: 10, height: 10, borderRadius: 5 },
  routeText:        { flex: 1, fontSize: 12, color: C.text },
  routeLine:        { width: 1.5, height: 14, backgroundColor: C.border, marginLeft: 4.5, marginVertical: 3 },
  actionBox:        { backgroundColor: C.white, margin: 14, marginTop: 0, borderRadius: 20, padding: 18, borderWidth: 1, borderColor: C.border },
  actionTitle:      { fontSize: 14, fontWeight: '800', color: C.text, marginBottom: 8 },
  actionDesc:       { fontSize: 12, color: C.muted, marginBottom: 16, lineHeight: 18 },
  actionBtn:        { borderRadius: 16, padding: 16, alignItems: 'center' },
  actionBtnText:    { color: '#fff', fontWeight: '800', fontSize: 15 },
  warningBanner:    { borderRadius: 12, padding: 12, marginBottom: 14, borderWidth: 1, borderColor: '#F39C12' },
  otpRow:           { flexDirection: 'row', gap: 10 },
  otpInput:         { flex: 1, backgroundColor: C.bg, borderRadius: 14, padding: 14, fontSize: 22, letterSpacing: 10, textAlign: 'center', fontWeight: '800', color: C.text, borderWidth: 1.5, borderColor: C.border },
  otpBtn:           { borderRadius: 14, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  inProgressBanner: { flexDirection: 'row', gap: 12, alignItems: 'center', backgroundColor: C.successBg, borderRadius: 14, padding: 14, marginBottom: 16 },
  liveStats:        { flexDirection: 'row', gap: 10, marginBottom: 16 },
  liveStat:         { flex: 1, backgroundColor: C.bg, borderRadius: 14, padding: 12, alignItems: 'center' },
  // Gender verification modal
  modalOverlay:     { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end' },
  genderModal:      { backgroundColor: '#fff', borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 28, alignItems: 'center' },
  genderModalTitle: { fontSize: 18, fontWeight: '800', color: C.text, marginBottom: 10, textAlign: 'center' },
  genderModalDesc:  { fontSize: 13, color: C.muted, textAlign: 'center', lineHeight: 20, marginBottom: 14 },
  genderModalDetails: { backgroundColor: C.bg, borderRadius: 14, padding: 14, width: '100%', marginBottom: 14 },
  genderDetailLabel: { fontSize: 11, color: C.muted, fontWeight: '600', marginBottom: 2 },
  genderDetailValue: { fontSize: 13, color: C.text, fontWeight: '700', marginBottom: 8 },
  genderQuestion:   { fontSize: 14, fontWeight: '700', color: C.text, textAlign: 'center' },
  genderBtn:        { flex: 1, borderRadius: 14, padding: 14, alignItems: 'center' },
  genderBtnText:    { color: '#fff', fontWeight: '800', fontSize: 13 },
  // Done screen
  doneScreen:       { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  doneTitle:        { color: '#fff', fontSize: 28, fontWeight: '800', marginBottom: 8 },
  doneSub:          { color: 'rgba(255,255,255,0.75)', fontSize: 14, marginBottom: 28 },
  doneCard:         { backgroundColor: 'rgba(255,255,255,0.18)', borderRadius: 20, padding: 20, width: '100%', marginBottom: 28, borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' },
  doneRow:          { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.15)' },
  doneLbl:          { color: 'rgba(255,255,255,0.65)', fontSize: 12 },
  doneVal:          { color: '#fff', fontSize: 13, fontWeight: '700' },
  homeBtn:          { backgroundColor: '#fff', borderRadius: 18, paddingHorizontal: 32, paddingVertical: 16 },
  // Phase 3
  map:              { height: 220 },
  timerText:        { color: '#fff', fontWeight: '800', fontSize: 15 },
  callLink:         { color: C.info, fontWeight: '700', fontSize: 12, marginTop: 4 },
  stopTabs:         { flexDirection: 'row', gap: 8, marginHorizontal: 14, marginTop: 14 },
  stopTab:          { flex: 1, padding: 10, borderRadius: 14, borderWidth: 2, borderColor: C.border, backgroundColor: C.white },
  stopTabActive:    { borderColor: C.rose, backgroundColor: C.rosePale },
  stopTabName:      { fontSize: 12, fontWeight: '700', color: C.text },
  stopTabStatus:    { fontSize: 10, fontWeight: '700', marginTop: 2 },
});
