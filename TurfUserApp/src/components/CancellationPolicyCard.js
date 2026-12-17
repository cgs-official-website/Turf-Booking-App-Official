import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Feather from 'react-native-vector-icons/Feather';
import useTheme from '../hooks/useTheme';

/**
 * Reads the vendor's cancellation window from a turf object.
 * hours: null = free cancellation until slot start, 0 = not allowed, N = N hours before.
 */
export const getCancellationPolicy = (turf) => {
    const raw = turf?.cancellationPolicy?.hours
        ?? turf?.cancellationHours
        ?? turf?.slotConfig?.cancellationHours
        ?? null;
    const hours = raw === null || raw === undefined || raw === '' ? null : Number(raw);
    if (hours === null || Number.isNaN(hours)) {
        return { hours: null, allowed: true, title: 'Free cancellation', text: 'Cancel any time before your slot starts.' };
    }
    if (hours === 0) {
        return { hours: 0, allowed: false, title: 'No cancellation', text: 'Once confirmed by the turf owner, this booking cannot be cancelled.' };
    }
    return {
        hours,
        allowed: true,
        title: `Free cancellation up to ${hours} hr${hours === 1 ? '' : 's'} before`,
        text: `You can cancel a confirmed booking until ${hours} hour${hours === 1 ? '' : 's'} before your slot starts. After that it cannot be cancelled.`,
    };
};

export default function CancellationPolicyCard({ turf, style, compact = false }) {
    const { C } = useTheme();
    const policy = getCancellationPolicy(turf);
    const tint = policy.allowed ? C.primary : '#DC2626';
    const bg = policy.allowed ? C.primaryLight : 'rgba(220, 38, 38, 0.08)';

    return (
        <View style={[styles.card, { backgroundColor: bg, borderColor: tint + '33' }, style]}>
            <View style={[styles.iconBox, { backgroundColor: tint + '1F' }]}>
                <Feather name={policy.allowed ? 'rotate-ccw' : 'slash'} size={16} color={tint} />
            </View>
            <View style={{ flex: 1 }}>
                <Text style={[styles.title, { color: C.text }]}>{policy.title}</Text>
                {!compact && <Text style={[styles.text, { color: C.subtext }]}>{policy.text}</Text>}
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    card: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 14, padding: 12 },
    iconBox: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
    title: { fontSize: 13, fontWeight: '800' },
    text: { fontSize: 12, marginTop: 2, lineHeight: 17 },
});
