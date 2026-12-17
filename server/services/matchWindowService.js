const prisma = require('../config/prisma');

// Extra minutes after the slot ends during which a match can still be created / resumed.
// 0 = a match lives exactly as long as its booked slot (start time to end time).
const GRACE_MINUTES = 0;

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
};

/** Booking date + HH:mm are stored as India time. */
function getWindow(booking) {
  const day = booking.bookingDate.toISOString().slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00+05:30`);
  const start = toMinutes(booking.startTime);
  let end = toMinutes(booking.endTime); // "24:00" is handled
  if (end <= start) end += 24 * 60;
  return {
    date: day,
    opensAt: new Date(midnight + start * 60000),
    closesAt: new Date(midnight + (end + GRACE_MINUTES) * 60000),
  };
}

function describe(booking, match) {
  const w = getWindow(booking);
  return {
    bookingId: booking.bookingId,
    turfId: booking.turfId,
    turfName: booking.turf?.name || 'Turf',
    turfSports: booking.turf?.sports || [],
    sport: booking.sport || null,
    date: w.date,
    startTime: booking.startTime,
    endTime: booking.endTime,
    opensAt: w.opensAt,
    closesAt: w.closesAt,
    existingMatch: match ? { id: match.id, status: match.status } : null,
  };
}

async function listForUser(userId, now = new Date()) {
  // Yesterday onwards, so a late-night slot plus grace time is not missed.
  const from = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const bookings = await prisma.booking.findMany({
    where: {
      userId,
      // The cron job turns "confirmed" into "completed" when the slot ends,
      // so both must be accepted during the grace time.
      bookingStatus: { in: ['confirmed', 'completed'] },
      bookingDate: { gte: from },
    },
    orderBy: [{ bookingDate: 'asc' }, { startTime: 'asc' }],
    take: 50,
  });

  const turfs = await prisma.turf.findMany({
    where: { id: { in: bookings.map((b) => b.turfId) } },
    select: { id: true, name: true, sports: true },
  });
  const matches = await prisma.match.findMany({
    where: { bookingId: { in: bookings.map((b) => b.bookingId) } },
    select: { id: true, status: true, bookingId: true },
  });

  const items = bookings.map((b) =>
    describe(
      { ...b, turf: turfs.find((t) => t.id === b.turfId) },
      matches.find((m) => m.bookingId === b.bookingId)
    )
  );

  return {
    graceMinutes: GRACE_MINUTES,
    eligible: items.filter(
      (i) => i.opensAt <= now && now <= i.closesAt && i.existingMatch?.status !== 'completed'
    ),
    upcoming: items.find((i) => i.opensAt > now) || null,
  };
}

/**
 * Close every match whose booked slot is over. Live and created matches become
 * "completed" (read-only) so they move to history and can no longer be resumed.
 * Matches without a booking (old data) are left alone.
 *
 * @param {object} extraWhere  e.g. { createdBy: uid } to limit the work to one user
 * @returns {Promise<number>} how many matches were closed
 */
async function closeExpiredMatches(extraWhere = {}, now = new Date()) {
  const open = await prisma.match.findMany({
    where: { ...extraWhere, status: { in: ['created', 'live'] }, bookingId: { not: null } },
    select: { id: true, bookingId: true, status: true, scorecard: true },
    take: 500,
  });
  if (open.length === 0) return 0;

  const bookings = await prisma.booking.findMany({
    where: { bookingId: { in: open.map((m) => m.bookingId) } },
    select: { bookingId: true, bookingDate: true, startTime: true, endTime: true },
  });
  const byId = new Map(bookings.map((b) => [b.bookingId, b]));

  let closed = 0;
  for (const m of open) {
    const b = byId.get(m.bookingId);
    if (!b) continue;
    if (now <= getWindow(b).closesAt) continue;

    const sc = m.scorecard && typeof m.scorecard === 'object' ? m.scorecard : {};
    const innings = Array.isArray(sc.innings) ? sc.innings : [];
    const balls = innings.reduce((sum, i) => sum + (Number(i?.legalBalls) || 0), 0);
    const hasAnyPlay = balls > 0 || Boolean(sc.football || sc.badminton || sc.volleyball || sc.basketball || sc.tennis);
    const resultText = sc.resultText || (hasAnyPlay ? 'Match ended: booked slot time is over' : 'Match not played');

    // Only close it if nobody finished it in the meantime.
    const res = await prisma.match.updateMany({
      where: { id: m.id, status: { in: ['created', 'live'] } },
      data: { status: 'completed', scorecard: { ...sc, resultText, result: resultText, autoClosed: true } },
    });
    closed += res.count;
  }
  return closed;
}

module.exports = { GRACE_MINUTES, getWindow, listForUser, closeExpiredMatches };
