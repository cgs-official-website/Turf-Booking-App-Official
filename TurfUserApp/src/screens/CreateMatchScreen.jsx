import React, { useState, useCallback, useMemo } from 'react';
import {
  View, Text, StyleSheet, ScrollView,
  TouchableOpacity, Modal, FlatList, ActivityIndicator, Alert,
} from 'react-native';
import Feather from 'react-native-vector-icons/Feather';
import { SPACING, RADIUS, FONT, SHADOW } from '../utils/theme';
import useTheme from '../hooks/useTheme';
import { getSportIconComponent } from '../components/SportChip';
import { matchStorage } from '../utils/matchStorage';
import { client } from '../api/client';
import { useFocusEffect } from '@react-navigation/native';
import PrimaryButton from '../components/PrimaryButton';

const ALL_SPORTS = ['Cricket', 'Football', 'Badminton', 'Volleyball', 'Basketball', 'Tennis'];

// "2026-12-17" -> "17 Dec"
const shortDate = (d) => {
  const [, m, day] = String(d).split('-').map(Number);
  return `${day} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}`;
};

// "19:00" -> "7:00 PM"
const time12 = (t) => {
  const [h, m] = String(t).split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h % 24 >= 12 ? 'PM' : 'AM'}`;
};

export default function CreateMatchScreen({ route, navigation }) {
  const params = route.params || {};
  const { C, dark } = useTheme();

  const [slots, setSlots] = useState([]);
  const [upcoming, setUpcoming] = useState(null);
  const [graceMinutes, setGraceMinutes] = useState(0);
  const [selectedId, setSelectedId] = useState(params.bookingId || null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [sport, setSport] = useState(params.sport || null);
  const [sportModal, setSportModal] = useState(false);

  const [strangers, setStrangers] = useState(null); // 'yes' | 'no'
  const [saving, setSaving] = useState(false);

  const loadSlots = useCallback(async () => {
    setLoadError('');
    try {
      const res = await client.get('/matches/eligible-bookings');
      setSlots(res?.eligible || []);
      setUpcoming(res?.upcoming || null);
      if (res?.graceMinutes) setGraceMinutes(res.graceMinutes);
    } catch (err) {
      setSlots([]);
      setLoadError(err.message || 'Could not load your bookings');
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => { loadSlots(); }, [loadSlots]));

  // The tapped booking if it is open now, otherwise the first open one.
  const slot = slots.find((x) => x.bookingId === selectedId)
    || (params.bookingId ? null : slots[0])
    || null;

  // Only the sports offered by the booked turf; full list if the turf has none saved
  const availableSports = useMemo(() => {
    const turfSports = slot?.turfSports;
    if (!Array.isArray(turfSports) || turfSports.length === 0) return ALL_SPORTS;
    return Array.from(new Set(turfSports.map((s) => {
      const lower = String(s).trim().toLowerCase();
      return ALL_SPORTS.find((a) => a.toLowerCase() === lower) || s;
    })));
  }, [slot]);

  const findSport = (name) =>
    availableSports.find((a) => a.toLowerCase() === String(name || '').toLowerCase());
  const activeSport = findSport(sport) || findSport(slot?.sport) || availableSports[0];

  const existing = slot?.existingMatch;
  const canProceed = Boolean(slot) && (Boolean(existing) || strangers !== null);

  const handleNext = async () => {
    if (!canProceed || saving) return;
    if (existing) {
      navigation.navigate('Match', { matchId: existing.id });
      return;
    }
    setSaving(true);
    try {
      const match = await matchStorage.createMatch({
        bookingId: slot.bookingId,
        turfId: slot.turfId,
        place: slot.turfName,
        sport: activeSport,
        date: slot.date,
        time: `${slot.startTime} - ${slot.endTime}`,
        playWithStrangers: strangers === 'yes',
      });
      navigation.navigate('SelectPlayers', { matchId: match.id });
    } catch (err) {
      Alert.alert('Match not created', err.message || 'Please try again');
      loadSlots();
    } finally {
      setSaving(false);
    }
  };

  const lockedField = (icon, value) => (
    <View style={[styles.inputBox, { backgroundColor: C.card, borderColor: C.border }]}>
      <Feather name={icon} size={16} color={C.primary} style={{ marginRight: 8 }} />
      <Text style={[styles.inputText, { color: C.text, flex: 1 }]} numberOfLines={1}>{value}</Text>
      <Feather name="lock" size={14} color={C.caption} />
    </View>
  );

  return (
    <View style={[styles.root, { backgroundColor: C.bg }]}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={[styles.backBtn, { backgroundColor: C.card, borderColor: C.border }]}
          activeOpacity={0.7}
        >
          <Feather name="arrow-left" size={18} color={C.text} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: C.text }]}>Create Match Room</Text>
        <View style={{ width: 38 }} />
      </View>

      {/* Step progress */}
      <View style={styles.stepsRow}>
        <View style={[styles.stepBar, { backgroundColor: C.primary }]} />
        <View style={[styles.stepBar, { backgroundColor: C.border }]} />
        <View style={[styles.stepBar, { backgroundColor: C.border }]} />
      </View>

      <ScrollView contentContainerStyle={{ padding: SPACING.lg, paddingBottom: 60 }} showsVerticalScrollIndicator={false}>
        <Text style={[styles.sectionTitle, { color: C.text }]}>Match Configuration</Text>

        {loading ? (
          <ActivityIndicator color={C.primary} style={{ marginTop: 40 }} />
        ) : !slot ? (
          <View style={[styles.emptyBox, { backgroundColor: C.card, borderColor: C.border }]}>
            <Feather name="calendar" size={32} color={C.primary} />
            <Text style={[styles.emptyTitle, { color: C.text }]}>
              {loadError ? 'Could not load bookings' : 'No booking open right now'}
            </Text>
            <Text style={[styles.emptyText, { color: C.subtext }]}>
              {loadError || `You can create a match from your slot start time until ${graceMinutes > 0 ? `${graceMinutes} minutes after it ends` : 'your slot ends'}.`}
            </Text>
            {!loadError && upcoming && (
              <Text style={[styles.emptyText, { color: C.text, fontWeight: '700' }]}>
                Next: {upcoming.turfName}, {shortDate(upcoming.date)} at {time12(upcoming.startTime)}
              </Text>
            )}
            <PrimaryButton
              title={loadError ? 'Try Again' : 'Book a Slot'}
              onPress={loadError ? loadSlots : () => navigation.navigate('Explore')}
              style={{ marginTop: 16, alignSelf: 'stretch' }}
            />
          </View>
        ) : (
          <>
            {slots.length > 1 && slots.map((x) => (
              <TouchableOpacity
                key={x.bookingId}
                style={[styles.slotChip, { borderColor: x.bookingId === slot.bookingId ? C.primary : C.border, backgroundColor: C.card }]}
                onPress={() => setSelectedId(x.bookingId)}
              >
                <Text style={{ color: C.text, fontWeight: '700', fontSize: 12 }}>
                  {x.turfName} • {time12(x.startTime)} - {time12(x.endTime)}
                </Text>
              </TouchableOpacity>
            ))}

            <Text style={[styles.label, { color: C.text }]}>Venue / Stadium</Text>
            {lockedField('map-pin', slot.turfName)}

            <Text style={[styles.label, { color: C.text }]}>Sport Category</Text>
            <TouchableOpacity
              style={[styles.inputBox, { backgroundColor: C.card, borderColor: C.border }]}
              onPress={() => setSportModal(true)}
              disabled={Boolean(existing)}
              activeOpacity={0.8}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, paddingRight: 8 }}>
                {getSportIconComponent(activeSport, 16, C.primary)}
                <Text style={[styles.inputText, { marginLeft: 8, color: C.text }]} numberOfLines={1}>
                  {activeSport}
                </Text>
              </View>
              <Feather name="chevron-down" size={18} color={C.subtext} />
            </TouchableOpacity>

            <View style={styles.row2}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.label, { color: C.text }]}>Game Date</Text>
                {lockedField('calendar', shortDate(slot.date))}
              </View>
              <View style={{ width: SPACING.md }} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.label, { color: C.text }]}>Match Time</Text>
                {lockedField('clock', time12(slot.startTime))}
              </View>
            </View>
          </>
        )}

        {!loading && slot && !existing && (
          <>
            {/* Play with strangers */}
            <Text style={[styles.label, { marginTop: SPACING.lg, color: C.text }]}>
              Open to Public Players?
            </Text>
            <Text style={[styles.sublabel, { color: C.subtext }]}>
              Allow other players in your city to request joining this match room
            </Text>
            <View style={styles.toggleRow}>
              <TouchableOpacity
                style={[
                  styles.toggleBtn,
                  { backgroundColor: strangers === 'yes' ? C.primary : C.card, borderColor: strangers === 'yes' ? C.primary : C.border },
                ]}
                onPress={() => setStrangers('yes')}
                activeOpacity={0.8}
              >
                <Text style={[styles.toggleText, { color: strangers === 'yes' ? '#FFFFFF' : C.text }]}>
                  Yes, Open Match
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.toggleBtn,
                  { backgroundColor: strangers === 'no' ? C.primary : C.card, borderColor: strangers === 'no' ? C.primary : C.border },
                ]}
                onPress={() => setStrangers('no')}
                activeOpacity={0.8}
              >
                <Text style={[styles.toggleText, { color: strangers === 'no' ? '#FFFFFF' : C.text }]}>
                  No, Private Squad
                </Text>
              </TouchableOpacity>
            </View>
          </>
        )}
      </ScrollView>

      {/* Footer CTA */}
      <View style={[styles.footer, { backgroundColor: C.card, borderTopColor: C.border }]}>
        <PrimaryButton
          title={existing ? 'Continue Your Match →' : 'Continue to Select Players →'}
          onPress={handleNext}
          loading={saving}
          disabled={!canProceed}
        />
      </View>

      {/* Sport selection modal */}
      <Modal visible={sportModal} transparent animationType="fade" onRequestClose={() => setSportModal(false)}>
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setSportModal(false)}
        >
          <View style={[styles.modalBox, { backgroundColor: C.card, borderColor: C.border }, SHADOW.floating]}>
            <Text style={[styles.modalTitle, { color: C.text }]}>Select Sport</Text>
            {availableSports.length < ALL_SPORTS.length && (
              <Text style={{ fontSize: 11, color: '#64748B', marginBottom: 6, textAlign: 'center' }}>
                Showing sports available at {slot?.turfName}
              </Text>
            )}
            <FlatList
              data={availableSports}
              keyExtractor={(i) => i}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[styles.sportRow, { borderBottomColor: C.border }]}
                  onPress={() => { setSport(item); setSportModal(false); }}
                  activeOpacity={0.7}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    <View style={[styles.sportIconWrap, { backgroundColor: C.bgSoft }]}>
                      {getSportIconComponent(item, 18, C.primary)}
                    </View>
                    <Text style={[styles.sportRowText, { color: C.text }]}>{item}</Text>
                  </View>
                  {activeSport === item && <Feather name="check" size={18} color={C.primary} />}
                </TouchableOpacity>
              )}
            />
          </View>
        </TouchableOpacity>
      </Modal>


    </View>
  );
}

const styles = StyleSheet.create({
  emptyBox: { alignItems: 'center', borderWidth: 1.5, borderRadius: RADIUS.lg, padding: 24, marginTop: 12 },
  emptyTitle: { fontSize: 16, fontWeight: '800', marginTop: 12 },
  emptyText: { fontSize: 13, textAlign: 'center', marginTop: 8 },
  slotChip: { borderWidth: 1.5, borderRadius: RADIUS.lg, padding: 12, marginBottom: 8 },
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: SPACING.lg, paddingTop: 52, paddingBottom: 12 },
  backBtn: { width: 38, height: 38, borderRadius: 19, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...FONT.h2, fontSize: 18, fontWeight: '800' },
  stepsRow: { flexDirection: 'row', gap: 6, paddingHorizontal: SPACING.lg, marginBottom: 12 },
  stepBar: { flex: 1, height: 4, borderRadius: 2 },
  sectionTitle: { ...FONT.h2, fontSize: 18, fontWeight: '800', marginBottom: 12 },
  label: { fontSize: 13, fontWeight: '700', marginTop: 12, marginBottom: 6 },
  sublabel: { fontSize: 12, marginBottom: 8 },
  inputBox: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1.5, borderRadius: RADIUS.lg, paddingHorizontal: 14, height: 50 },
  inputText: { fontSize: 14, flex: 1 },
  row2: { flexDirection: 'row', marginTop: 4 },
  toggleRow: { flexDirection: 'row', gap: 10, marginTop: 4 },
  toggleBtn: { flex: 1, borderWidth: 1.5, borderRadius: RADIUS.lg, paddingVertical: 14, alignItems: 'center' },
  toggleText: { fontWeight: '800', fontSize: 13 },
  footer: { padding: SPACING.lg, borderTopWidth: 1 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.65)', justifyContent: 'center', padding: SPACING.lg },
  modalBox: { borderRadius: RADIUS.xxl, padding: 20, borderWidth: 1 },
  turfModalBox: { borderRadius: RADIUS.xxl, padding: 20, borderWidth: 1, maxHeight: '80%' },
  modalHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  modalTitle: { ...FONT.h2, fontSize: 18, fontWeight: '800', marginBottom: 14 },
  searchBox: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: RADIUS.md, paddingHorizontal: 12, height: 44, marginBottom: 12 },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 0 },
  turfOptionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12, paddingHorizontal: 8, borderBottomWidth: 1, borderRadius: RADIUS.sm },
  turfRowName: { fontSize: 15, fontWeight: '800' },
  turfRowLoc: { fontSize: 12 },
  customGroundWrap: { marginTop: 12, paddingTop: 12, borderTopWidth: 1 },
  customGroundLabel: { fontSize: 12, fontWeight: '600' },
  customGroundInput: { flex: 1, height: 42, borderWidth: 1, borderRadius: RADIUS.md, paddingHorizontal: 12, fontSize: 13 },
  customApplyBtn: { paddingHorizontal: 16, height: 42, borderRadius: RADIUS.md, alignItems: 'center', justifyContent: 'center' },
  sportRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: 1 },
  sportIconWrap: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  sportRowText: { fontSize: 15, fontWeight: '700' },
});