const cron = require('node-cron');
const bookingService = require('../services/bookingService');
const cacheService = require('../services/cacheService');
const notificationService = require('../services/notificationService');
const matchWindowService = require('../services/matchWindowService');

/**
 * Scheduled Background Jobs using node-cron
 */
const initCronJobs = () => {
  // Run every 60 seconds
  cron.schedule('*/1 * * * *', async () => {
    try {
      const now = new Date();

      // ── Job 1: Auto-complete confirmed bookings past endTime ──
      const completedCount = await bookingService.autoCompleteConfirmedBookings(now);
      if (completedCount > 0) {
        console.log(`⏱️ Auto-completed ${completedCount} booking(s)`);
      }

      // ── Auto-reject unanswered requests whose slot is over ──
      const rejected = await bookingService.autoRejectExpiredRequests(now);
      for (const b of rejected) {
        const date = b.bookingDate.toISOString().slice(0, 10);
        await cacheService.invalidateSlots(b.turfId, date);
        await cacheService.invalidateDashboard(b.vendorId);
        notificationService.sendNotification({
          recipientId: b.userId,
          recipientRole: 'user',
          title: 'Booking Request Expired',
          body: `Your request for ${date}, ${b.startTime} - ${b.endTime} was not accepted in time.`,
          type: 'booking',
          data: { bookingId: b.bookingId, turfId: b.turfId, screen: 'BookingDetail', type: 'booking' },
        }).catch((err) => console.warn('Expiry notification failed:', err.message));
      }
      if (rejected.length > 0) {
        console.log(`⌛ Auto-rejected ${rejected.length} expired request(s)`);
      }

      // ── Move matches whose booked slot has ended into history (read-only) ──
      const closedMatches = await matchWindowService.closeExpiredMatches({}, now);
      if (closedMatches > 0) {
        console.log(`🏏 Closed ${closedMatches} match(es) whose slot ended`);
      }

      // ── Job 2: Clean up expired 5-minute slot reservations ──
      const cleanedCount = await bookingService.cleanupExpiredReservations(now);
      if (cleanedCount > 0) {
        console.log(`🧹 Cleaned up ${cleanedCount} expired reservation(s)`);
      }
    } catch (err) {
      console.error('Cron job error:', err.message);
    }
  });

  console.log('✅ Background cron jobs initialized (auto-complete & reservation cleaner)');
};

module.exports = {
  initCronJobs,
};
