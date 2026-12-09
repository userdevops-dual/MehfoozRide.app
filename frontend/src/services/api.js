// frontend/src/services/api.js
import axios from 'axios';

// Backend address. Set EXPO_PUBLIC_BACKEND_URL in the project's .env (see .env.example),
// e.g. http://192.168.1.20:5000 for a real phone on the same Wi-Fi, or your HTTPS server.
// Without it the Android emulator's address for this computer is used.
export const BACKEND_URL = (process.env.EXPO_PUBLIC_BACKEND_URL || 'http://10.0.2.2:5000').replace(/\/+$/, '');

const api = axios.create({
  baseURL: `${BACKEND_URL}/api`,
  timeout: 10000,
});

// Current JWT — set by AuthContext on login / signup / session restore
let authToken = null;
export const setAuthToken = (token) => { authToken = token; };
export const getAuthToken = () => authToken;

// Add auth token to every request
api.interceptors.request.use((config) => {
  if (authToken) config.headers.Authorization = `Bearer ${authToken}`;
  return config;
});

export default api;

// Image from our API that needs the login token (driver photos, admin document views).
// path: '/api/…' as returned by the server. Use as <Image source={authImage(path)} />.
export const authImage = (path) => path
  ? { uri: `${BACKEND_URL}${path}`, headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} }
  : null;
// Full address of a link the server returns as a path (e.g. the live trip link)
export const fullUrl = (pathOrUrl) => !pathOrUrl ? null : /^https?:/.test(pathOrUrl) ? pathOrUrl : `${BACKEND_URL}${pathOrUrl}`;

// ── Auth API ──────────────────────────────────────────────────────────────
// Image picked with expo-image-picker → multipart file part
const toFilePart = (img, name) => ({
  uri:  img.uri,
  name: img.fileName || `${name}.${(img.mimeType || 'image/jpeg').split('/')[1]}`,
  type: img.mimeType || 'image/jpeg',
});

export const authAPI = {
  // fields: name, email, phone, password, role, cnic, phoneVerificationToken, driver fields
  // images: { front, back } — CNIC photos from expo-image-picker
  signup: (fields, images) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null) fd.append(k, String(v)); });
    fd.append('cnicFront', toFilePart(images.front, 'cnic-front'));
    fd.append('cnicBack',  toFilePart(images.back,  'cnic-back'));
    return api.post('/auth/signup', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    }).then(r => r.data);
  },
  sendOTP:       (phone)      => api.post('/auth/send-otp', { phone }).then(r => r.data),
  verifyOTP:     (phone, otp) => api.post('/auth/verify-phone-otp', { phone, otp }).then(r => r.data),
  login:         (data)   => api.post('/auth/login',  data).then(r => r.data),
  getMe:         ()       => api.get('/auth/me').then(r => r.data),
  updateProfile: (data)   => api.put('/auth/update-profile', data).then(r => r.data),
  changePassword:(currentPassword, newPassword) =>
    api.put('/auth/change-password', { currentPassword, newPassword }).then(r => r.data),
  // NEW: CNIC verification
  verifyCNIC:    (cnic)   => api.post('/auth/verify-cnic', { cnic }).then(r => r.data),
};

// ── Ride API ──────────────────────────────────────────────────────────────
export const rideAPI = {
  // { pickupCoordinates, dropoffCoordinates ([lng, lat]), rideType, isPooled } → real routes + fares
  estimate:  (data)       => api.post('/rides/estimate', data, { timeout: 30000 }).then(r => r.data),
  book:      (data)       => api.post('/rides', data, { timeout: 30000 }).then(r => r.data),
  accept:    (rideId)     => api.put(`/rides/${rideId}/accept`).then(r => r.data),
  decline:   (rideId)     => api.put(`/rides/${rideId}/decline`).then(r => r.data),
  arrived:   (rideId)     => api.put(`/rides/${rideId}/arrived`).then(r => r.data),
  verifyOTP: (rideId, otp)=> api.post(`/rides/${rideId}/verify-otp`, { otp }).then(r => r.data),
  complete:  (rideId)     => api.put(`/rides/${rideId}/complete`).then(r => r.data),
  cancel:    (rideId, reason) => api.put(`/rides/${rideId}/cancel`, { reason }).then(r => r.data),
  rate:      (rideId, data)   => api.post(`/rides/${rideId}/rate`, data).then(r => r.data),
  sos:       (rideId)     => api.post(`/rides/${rideId}/sos`).then(r => r.data),
  // Safe points (real map locations) for an active ride
  addSafePoint:     (rideId, point)   => api.post(`/rides/${rideId}/safe-points`, point).then(r => r.data),
  removeSafePoint:  (rideId, pointId) => api.delete(`/rides/${rideId}/safe-points/${pointId}`).then(r => r.data),
  requestSafePoint: (rideId, pointId) => api.post(`/rides/${rideId}/safe-points/${pointId}/request`, null, { timeout: 30000 }).then(r => r.data),
  ackSafePoint:     (rideId)          => api.put(`/rides/${rideId}/safe-point-ack`).then(r => r.data),
  cancelSafePointRequest: (rideId)  => api.delete(`/rides/${rideId}/safe-point-request`).then(r => r.data),
  // Route deviation alert answer: 'trust' | 'review' | 'report' | 'sos' (monitoring continues)
  respondToDeviation: (rideId, response, details) => api.post(`/rides/${rideId}/route-deviation/response`, { response, details }).then(r => r.data),
  // Complaints about the driver — separate from rating
  complain:   (rideId, data) => api.post(`/rides/${rideId}/complaints`, data).then(r => r.data),
  complaints: (rideId)       => api.get(`/rides/${rideId}/complaints`).then(r => r.data),
  // Driver: road route + turn-by-turn steps to pickup (before trip) or destination (on trip)
  navigation: (rideId, here) => api.get(`/rides/${rideId}/navigation`, { params: here ? { lat: here.latitude, lng: here.longitude } : {}, timeout: 30000 }).then(r => r.data),
  guardianSms:      (rideId, event, results) => api.post(`/rides/${rideId}/guardian-sms`, { event, results }).then(r => r.data),
  getById:   (rideId)     => api.get(`/rides/${rideId}`).then(r => r.data),
  // Driver: her unfinished trip (to resume it after the app restarts)
  driverCurrent: ()        => api.get('/rides/driver/current').then(r => r.data),
  // { as?: 'passenger', status?: 'completed'|'cancelled'|'active', page?, limit? }
  getMyRides:(params = {}) => api.get('/rides/my-rides', { params: typeof params === 'string' ? { as: params } : params }).then(r => r.data),
  confirmPayment: (rideId, status, note) => api.put(`/rides/${rideId}/payment`, { status, note }).then(r => r.data),
  // NEW: real-time fare update
  getLiveFare:(rideId, distanceKm) => api.get(`/rides/${rideId}/live-fare`, { params: { distanceKm } }).then(r => r.data),
};

// ── Driver API ───────────────────────────────────────────────────────────
export const driverAPI = {
  getStats:  ()           => api.get('/driver/stats').then(r => r.data),
  getDocuments: () => api.get('/driver/documents').then(r => r.data),
  // files: { licensePhoto?, registrationPhoto?, profilePhoto? } from expo-image-picker; fields: licence/vehicle text
  uploadDocuments: (files = {}, fields = {}) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => { if (v !== undefined && v !== null) fd.append(k, String(v)); });
    Object.entries(files).forEach(([k, img]) => { if (img) fd.append(k, toFilePart(img, k)); });
    return api.put('/driver/documents', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 60000 }).then(r => r.data);
  },
  setOnline: (isOnline)   => api.put('/driver/online', { isOnline }).then(r => r.data),
};


// ── Maps (served by our backend — OpenStreetMap Nominatim + OSRM by default) ──
export const geoAPI = {
  // near: { latitude, longitude } — results are biased towards it
  search:  (q, near) => api.get('/geo/search', {
    params: { q, ...(near ? { lat: near.latitude, lng: near.longitude } : {}) }, timeout: 20000,
  }).then(r => r.data),
  reverse: ({ latitude, longitude }) =>
    api.get('/geo/reverse', { params: { lat: latitude, lng: longitude }, timeout: 20000 }).then(r => r.data),
  // Police stations, hospitals and busy public places near a point (OpenStreetMap)
  safePlaces: ({ latitude, longitude }, type) =>
    api.get('/geo/safe-places', { params: { lat: latitude, lng: longitude, ...(type ? { type } : {}) }, timeout: 45000 }).then(r => r.data),
};

// ── Emergency (SOS) sessions ────────────────────────────────────────────────
// coordinates are [lng, lat]
export const emergencyAPI = {
  start:    (data)              => api.post('/emergency', data, { timeout: 20000 }).then(r => r.data),
  active:   ()                  => api.get('/emergency/active').then(r => r.data),
  location: (id, coordinates, accuracy) => api.post(`/emergency/${id}/location`, { coordinates, accuracy }).then(r => r.data),
  resolve:  (id, note)          => api.put(`/emergency/${id}/resolve`, { note }).then(r => r.data),
  // results of the SMS her phone sent: [{ name, phone, status, reason }]
  deviceSms: (id, results)      => api.post(`/emergency/${id}/device-sms`, { results }).then(r => r.data),
};
