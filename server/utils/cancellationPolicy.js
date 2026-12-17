/**
 * Vendor-defined cancellation policy.
 *
 * Stored inside turf.slotConfig.cancellationHours (no schema change needed):
 *   undefined / null -> vendor has not set a policy (legacy: cancel any time before the slot starts)
 *   0                -> cancellation not allowed once the booking is confirmed
 *   N (1..168)       -> user may cancel up to N hours before the slot starts
 *
 * Pending requests (not yet accepted by the vendor) can always be withdrawn
 * by the user until the slot starts.
 */
const { getWindow } = require('../services/matchWindowService');

const MAX_HOURS = 168; // 7 days

/** Normalise any incoming value to null | 0..MAX_HOURS (integer). Returns undefined if invalid. */
function normalizeHours(value) {
    if (value === null || value === '' || value === 'none' || value === 'null') return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > MAX_HOURS) return undefined;
    return Math.round(n);
}

function labelFor(hours) {
    if (hours === null || hours === undefined) return 'Free cancellation until the slot starts';
    if (hours === 0) return 'Non-refundable: cancellation not allowed after confirmation';
    return `Cancel up to ${hours} hour${hours === 1 ? '' : 's'} before the slot starts`;
}

function getPolicy(turf) {
    const cfg = turf && turf.slotConfig && typeof turf.slotConfig === 'object' ? turf.slotConfig : {};
    const hours = normalizeHours(cfg.cancellationHours);
    const h = hours === undefined ? null : hours;
    return {
        hours: h,
        allowed: h !== 0,
        label: labelFor(h),
    };
}

/**
 * Decide whether a booking can be cancelled by its user right now.
 * @returns {{canCancel:boolean, code:string|null, message:string, deadline:Date|null, hours:number|null, policyLabel:string}}
 */
function evaluate(booking, turf, now = new Date()) {
    const policy = getPolicy(turf);
    const base = { hours: policy.hours, policyLabel: policy.label, deadline: null };

    if (!['pending', 'confirmed'].includes(booking.bookingStatus)) {
        return { ...base, canCancel: false, code: 'INVALID_STATUS', message: `This booking is ${booking.bookingStatus}.` };
    }

    const start = getWindow(booking).opensAt;

    // Request not yet accepted by the vendor: user can withdraw it until the slot starts.
    const hours = booking.bookingStatus === 'pending' ? null : policy.hours;
    const deadline = hours === null ? start : new Date(start.getTime() - hours * 3600 * 1000);
    base.deadline = deadline;

    if (hours === 0) {
        return { ...base, canCancel: false, code: 'CANCELLATION_NOT_ALLOWED', message: 'This turf does not allow cancellation after a booking is confirmed.' };
    }
    if (now >= start) {
        return { ...base, canCancel: false, code: 'SLOT_STARTED', message: 'This slot has already started and can no longer be cancelled.' };
    }
    if (now > deadline) {
        return { ...base, canCancel: false, code: 'CANCELLATION_WINDOW_CLOSED', message: `Cancellation closed ${hours} hour${hours === 1 ? '' : 's'} before the slot, as per the turf's policy.` };
    }
    return { ...base, canCancel: true, code: null, message: 'You can cancel this booking.' };
}

module.exports = { MAX_HOURS, normalizeHours, getPolicy, evaluate };
