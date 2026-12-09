// src/components/ComplaintForm.js — passenger complaint about the driver of a ride.
// Saved on the server (POST /api/rides/:id/complaints) with the passenger, driver,
// ride, category, description, feedback and time. Independent of the rating.
import React, { useState, useEffect } from 'react';
import { View, Text, TouchableOpacity, TextInput, StyleSheet, Alert, ActivityIndicator } from 'react-native';
import { rideAPI } from '../services/api';
import { C } from '../utils/theme';

// Must match Complaint.CATEGORIES on the server
export const COMPLAINT_CATEGORIES = [
  ['harassment',      '🚫 Harassment or inappropriate behaviour'],
  ['unsafe_driving',  '⚠️ Unsafe driving'],
  ['route_deviation', '🗺️ Route deviation'],
  ['misconduct',      '😠 Driver misconduct'],
  ['vehicle_issue',   '🚗 Vehicle-related issue'],
  ['other',           '📝 Other'],
];
const LABEL = Object.fromEntries(COMPLAINT_CATEGORIES);
const STATUS = { pending: '⏳ Waiting for review', reviewed: '👀 Reviewed', resolved: '✅ Resolved', dismissed: 'Closed' };

export default function ComplaintForm({ rideId, onSubmitted, compact = false }) {
  const [open,     setOpen]     = useState(!compact);
  const [category, setCategory] = useState('');
  const [text,     setText]     = useState('');
  const [feedback, setFeedback] = useState('');
  const [sending,  setSending]  = useState(false);
  const [mine,     setMine]     = useState([]);

  const load = () => rideId && rideAPI.complaints(rideId).then(r => setMine(r.complaints || [])).catch(() => {});
  useEffect(() => { load(); }, [rideId]);

  const submit = async () => {
    if (!category) { Alert.alert('Complaint', 'Choose what the complaint is about.'); return; }
    if (text.trim().length < 10) { Alert.alert('Complaint', 'Please describe what happened (at least 10 characters).'); return; }
    setSending(true);
    try {
      const res = await rideAPI.complain(rideId, { category, description: text.trim(), feedback: feedback.trim() });
      setCategory(''); setText(''); setFeedback('');
      setOpen(false);
      load();
      Alert.alert('Complaint submitted', res.message || 'The safety team will review it.');
      onSubmitted?.(res.complaint);
    } catch (e) {
      Alert.alert('Not submitted', e.response?.data?.message || 'Could not reach the server. Try again.');
    }
    setSending(false);
  };

  return (
    <View style={s.card}>
      <Text style={s.label}>COMPLAINT ABOUT THE DRIVER</Text>
      {mine.map(c => (
        <View key={c._id} style={s.sent}>
          <Text style={s.sentTitle}>{LABEL[c.category] || c.category}</Text>
          <Text style={s.small} numberOfLines={2}>{c.description}</Text>
          <Text style={[s.small, { fontWeight: '700' }]}>{STATUS[c.status] || c.status} · {new Date(c.createdAt).toLocaleString()}</Text>
        </View>
      ))}
      {!open ? (
        <TouchableOpacity onPress={() => setOpen(true)} style={s.openBtn}>
          <Text style={{ color: C.danger, fontWeight: '800' }}>🚩 {mine.length ? 'Submit another complaint' : 'Submit a complaint'}</Text>
        </TouchableOpacity>
      ) : (
        <>
          <Text style={s.small}>Sent privately to the Mehfooz Ride safety team — your driver does not see it.</Text>
          <View style={s.cats}>
            {COMPLAINT_CATEGORIES.map(([k, l]) => (
              <TouchableOpacity key={k} onPress={() => setCategory(k)} style={[s.cat, category === k && s.catOn]}>
                <Text style={[s.catTxt, category === k && { color: C.danger }]}>{l}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TextInput value={text} onChangeText={setText} placeholder="Describe what happened *" placeholderTextColor={C.muted}
            multiline maxLength={1500} style={s.input} />
          <TextInput value={feedback} onChangeText={setFeedback} placeholder="Anything else you want us to know (optional)" placeholderTextColor={C.muted}
            multiline maxLength={1000} style={[s.input, { minHeight: 50 }]} />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {compact && (
              <TouchableOpacity onPress={() => setOpen(false)} style={[s.submit, { backgroundColor: C.border, flex: 1 }]}>
                <Text style={[s.submitTxt, { color: C.text }]}>Cancel</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity onPress={submit} disabled={sending} style={[s.submit, { flex: 2 }]}>
              {sending ? <ActivityIndicator color="#fff" /> : <Text style={s.submitTxt}>Submit complaint</Text>}
            </TouchableOpacity>
          </View>
        </>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card:      { backgroundColor: '#fff', borderRadius: 18, padding: 16, borderWidth: 1, borderColor: C.border },
  label:     { fontSize: 10, fontWeight: '800', color: C.muted, letterSpacing: 1, marginBottom: 6 },
  small:     { fontSize: 11, color: C.muted, marginTop: 2 },
  sent:      { backgroundColor: '#FFF5F5', borderRadius: 12, padding: 10, marginBottom: 8 },
  sentTitle: { fontSize: 12, fontWeight: '800', color: C.text },
  openBtn:   { paddingVertical: 10, alignItems: 'center' },
  cats:      { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 10 },
  cat:       { borderWidth: 1.5, borderColor: C.border, borderRadius: 16, paddingHorizontal: 10, paddingVertical: 6 },
  catOn:     { borderColor: C.danger, backgroundColor: '#FFEBEE' },
  catTxt:    { fontSize: 11, color: C.text, fontWeight: '600' },
  input:     { borderWidth: 1, borderColor: C.border, borderRadius: 12, padding: 10, minHeight: 70, textAlignVertical: 'top', color: C.text, fontSize: 13, marginBottom: 8 },
  submit:    { backgroundColor: C.danger, borderRadius: 14, padding: 13, alignItems: 'center' },
  submitTxt: { color: '#fff', fontWeight: '800' },
});
