const prisma = require('../config/prisma');

// Extra minutes after the slot ends during which a match can still be created.
const GRACE_MINUTES = 20;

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

module.exports = { GRACE_MINUTES, getWindow, listForUser };
