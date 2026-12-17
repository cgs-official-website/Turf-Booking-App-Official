const prisma = require('../config/prisma');
const bookingService = require('../services/bookingService');
const { BookingError } = bookingService;
const storageService = require('../services/storageService');
const cacheService = require('../services/cacheService');
const notificationService = require('../services/notificationService');
const { sendSuccess, sendError, sendPaginated } = require('../utils/response');
const {
  vendorTurfSetupSchema,
  slotOverrideSchema,
  reportIssueSchema,
} = require('../utils/validators');
const { formatTurf } = require('./turfController');
const cancellationPolicy = require('../utils/cancellationPolicy');

/**
 * Format vendor profile object
 */
function formatVendor(v) {
  if (!v) return null;
  return {
    uid: v.id,
    id: v.id,
    name: v.name,
    email: v.email,
    phone: v.phone || '',
    kycStatus: v.kycStatus,
    role: 'vendor',
    subscription: v.subscription || { active: false },
    turfOnboardingComplete: v.turfOnboardingComplete,
    turfApprovalAcknowledged: v.turfApprovalAcknowledged,
    rejectionReason: v.rejectionReason || null,
    reviewedAt: v.reviewedAt || null,
    createdAt: v.createdAt,
  };
}

/**
 * Calculate dynamic live open slots for today for a vendor
 * Formula:
 * - Start with total slots for today based on operating hours (e.g. 06:00 to 23:00)
 * - Automatically subtract past/expired hours for today (e.g. startMin < currentMinutes)
 * - Subtract slots booked by customers
 * - Subtract slots blocked/frozen by vendor
 */
async function calculateVendorTodayOpenSlots(vendorId, targetTurfId = null) {
  const { dateStr: todayStr, timeStr: currentTimeStr } = bookingService.getKolkataTimeInfo();
  const [curH, curM] = currentTimeStr.split(':').map(Number);
  const currentMin = (isNaN(curH) ? 0 : curH) * 60 + (isNaN(curM) ? 0 : curM);

  const whereClause = { vendorId };
  if (targetTurfId) {
    whereClause.id = targetTurfId;
  }

  const turfs = await prisma.turf.findMany({
    where: whereClause,
  });

  if (!turfs || turfs.length === 0) {
    return 0;
  }

  let totalAvailableSlots = 0;

  for (const t of turfs) {
    const open = t.slotConfig?.openTime || '06:00';
    const close = t.slotConfig?.closeTime || '23:00';
    const duration = Number(t.slotConfig?.slotDurationMins) || 60;

    const [openH = 6, openM = 0] = String(open).split(':').map(Number);
    const [closeH = 23, closeM = 0] = String(close).split(':').map(Number);
    const startMin = (isNaN(openH) ? 6 : openH) * 60 + (isNaN(openM) ? 0 : openM);
    const endMin = (isNaN(closeH) ? 23 : closeH) * 60 + (isNaN(closeM) ? 0 : closeM);

    let bookedSlots = [];
    try {
      bookedSlots = await bookingService.activeForSlot(t.id, todayStr);
    } catch (err) {
      console.warn('activeForSlot check error:', err.message);
    }

    let blocked = [];
    try {
      const override = await prisma.slotOverride.findUnique({
        where: { turfId_date: { turfId: t.id, date: todayStr } },
      });
      if (override && Array.isArray(override.blockedSlots)) {
        blocked = override.blockedSlots;
      }
    } catch (err) {
      console.warn('Error reading slot overrides:', err.message);
    }

    for (let m = startMin; m < endMin; m += duration) {
      // Past / expired slots check:
      // If slot start minute is before current minute, it is expired/past
      if (m < currentMin) {
        continue;
      }

      const sH = String(Math.floor(m / 60)).padStart(2, '0');
      const sM = String(m % 60).padStart(2, '0');
      const eH = String(Math.floor((m + duration) / 60)).padStart(2, '0');
      const eM = String((m + duration) % 60).padStart(2, '0');
      const startTime = `${sH}:${sM}`;
      const endTime = `${eH}:${eM}`;
      const slotKey = `${startTime}-${endTime}`;

      // Customer booked check:
      const isBooked = bookedSlots.some((x) => {
        const xEnd = x.endTime || `${String(Number(x.startTime.split(':')[0]) + 1).padStart(2, '0')}:${x.startTime.split(':')[1] || '00'}`;
        return x.startTime < endTime && xEnd > startTime;
      });
      if (isBooked) {
        continue;
      }

      // Vendor blocked check:
      if (blocked.includes(startTime) || blocked.includes(slotKey)) {
        continue;
      }

      totalAvailableSlots++;
    }
  }

  return totalAvailableSlots;
}

const parseJsonValue = (v) => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return v; }
};

const toArrayValue = (v) => {
  const parsed = parseJsonValue(v);
  if (Array.isArray(parsed)) return parsed;
  return parsed ? [parsed] : [];
};

// "06:00 AM" -> "06:00", "11:00 PM" -> "23:00", "18:30" stays "18:30"
const to24h = (t) => {
  const s = String(t || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return s;
  let h = Number(m[1]);
  const min = m[2];
  const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${min}`;
};

const toNumberOrUndefined = (v) =>
  (v === undefined || v === null || v === '' || Number.isNaN(Number(v))) ? undefined : Number(v);


const vendorController = {
  formatVendor,

  /**
   * POST /api/v1/vendor/onboarding/turf-setup (Step 1)
   */
  async turfSetup(req, res) {
    try {
      const { uid } = req.user;

      // Handle multipart images if present
      const images = [];
      if (req.files && req.files.length > 0) {
        for (const file of req.files) {
          const uploadResult = await storageService.uploadFile(file, 'turfs');
          images.push(uploadResult.url);
        }
      }

      let parsedData = { ...req.body };
      if (typeof req.body.pricing === 'string') {
        try { parsedData.pricing = JSON.parse(req.body.pricing); } catch { }
      }
      if (typeof req.body.slotConfig === 'string') {
        try { parsedData.slotConfig = JSON.parse(req.body.slotConfig); } catch { }
      }
      if (typeof req.body.sportTypes === 'string') {
        try { parsedData.sportTypes = JSON.parse(req.body.sportTypes); } catch { }
      } else if (typeof req.body.sports === 'string') {
        try { parsedData.sportTypes = JSON.parse(req.body.sports); } catch { }
      } else if (Array.isArray(req.body.sports)) {
        parsedData.sportTypes = req.body.sports;
      }
      if (typeof req.body.amenities === 'string') {
        try { parsedData.amenities = JSON.parse(req.body.amenities); } catch { }
      } else if (typeof req.body.facilities === 'string') {
        try { parsedData.amenities = JSON.parse(req.body.facilities); } catch { }
      } else if (Array.isArray(req.body.facilities)) {
        parsedData.amenities = req.body.facilities;
      }
      if (typeof req.body.geo === 'string') {
        try { parsedData.geo = JSON.parse(req.body.geo); } catch { }
      }

      if (!parsedData.pricing && parsedData.price !== undefined) {
        parsedData.pricing = {
          baseRate: Number(parsedData.price) || 0,
          weekendRate: Number(parsedData.weekendPrice || parsedData.price) || 0,
          peakHourRate: Number(parsedData.eveningPrice || parsedData.price) || 0,
        };
      }

      if (!parsedData.slotConfig) {
        parsedData.slotConfig = {
          openTime: parsedData.openTime || '06:00',
          closeTime: parsedData.closeTime || '23:00',
          slotDurationMins: parsedData.slotDuration === '30 min' ? 30 : 60,
        };
      }

      const validated = vendorTurfSetupSchema.parse(parsedData);
      const turfId = `turf_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const baseRate = Number(validated.pricing?.baseRate || validated.price || 800);
      const sports = Array.isArray(validated.sportTypes) && validated.sportTypes.length > 0
        ? validated.sportTypes
        : ['Football', 'Cricket'];
      const finalImages = images.length > 0 ? images : (Array.isArray(parsedData.images) ? parsedData.images : []);

      const city = validated.location?.city || validated.city || 'Chennai';
      const address = validated.location?.address || validated.address || city;

      const turf = await prisma.turf.create({
        data: {
          id: turfId,
          vendorId: uid,
          name: validated.name,
          description: validated.description || '',
          sports,
          pricePerHour: baseRate,
          courtCount: Number(validated.courtCount || validated.numberOfCourts || 1),
          location: {
            city,
            address,
            geo: validated.geo || null,
          },
          city,
          lat: validated.geo?.lat ? Number(validated.geo.lat) : null,
          lng: validated.geo?.lng ? Number(validated.geo.lng) : null,
          slotConfig: validated.slotConfig,
          images: finalImages,
          amenities: Array.isArray(validated.amenities) ? validated.amenities : [],
          status: 'active',
          ratingAvg: 0.0,
          reviewsCount: 0,
        },
      });

      return sendSuccess(res, { turf: formatTurf(turf) }, 201);
    } catch (err) {
      console.error('turfSetup error:', err);
      return sendError(res, err.message || 'Failed to setup turf', 400, 'SETUP_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/onboarding/verification (Step 2 - Identity KYC)
   * Upserts into vendor_kyc_documents table for aadhaar and pan
   */
  async vendorVerification(req, res) {
    try {
      const { uid } = req.user;
      let files = {};

      if (Array.isArray(req.files)) {
        req.files.forEach((f) => {
          if (!files[f.fieldname]) files[f.fieldname] = [];
          files[f.fieldname].push(f);
        });
      } else if (req.files && typeof req.files === 'object') {
        files = req.files;
      }

      // Handle Aadhaar Card (Front and Back) or single Aadhaar file
      const aadhaarFrontDoc = (files.aadhaarFront && files.aadhaarFront[0]) || (files.aadhaar_front && files.aadhaar_front[0]);
      const aadhaarBackDoc = (files.aadhaarBack && files.aadhaarBack[0]) || (files.aadhaar_back && files.aadhaar_back[0]);
      const legacyAadhaarDoc = files.aadhaar && files.aadhaar[0];

      if (aadhaarFrontDoc || aadhaarBackDoc || legacyAadhaarDoc) {
        let frontUrl = null;
        let backUrl = null;

        if (aadhaarFrontDoc) {
          const resFront = await storageService.uploadFile(aadhaarFrontDoc, 'kyc');
          frontUrl = resFront.url;
        } else if (legacyAadhaarDoc) {
          const resAadhaar = await storageService.uploadFile(legacyAadhaarDoc, 'kyc');
          frontUrl = resAadhaar.url;
        }

        if (aadhaarBackDoc) {
          const resBack = await storageService.uploadFile(aadhaarBackDoc, 'kyc');
          backUrl = resBack.url;
        }

        // Store JSON structure if both sides uploaded, or single string URL
        let finalAadhaarUrl = frontUrl;
        if (frontUrl && backUrl) {
          finalAadhaarUrl = JSON.stringify({ front: frontUrl, back: backUrl });
        } else if (backUrl && !frontUrl) {
          finalAadhaarUrl = backUrl;
        }

        if (finalAadhaarUrl) {
          await prisma.vendorKycDocument.upsert({
            where: { vendorId_docType: { vendorId: uid, docType: 'aadhaar' } },
            update: {
              fileUrl: finalAadhaarUrl,
              status: 'pending',
              rejectionReason: null,
              reviewedAt: null,
            },
            create: {
              id: `kyc_${uid}_aadhaar`,
              vendorId: uid,
              docType: 'aadhaar',
              fileUrl: finalAadhaarUrl,
              status: 'pending',
            },
          });
        }
      }

      const panDoc = (files.pan && files.pan[0]) ||
        (files.panCard && files.panCard[0]) ||
        (files.pan_card && files.pan_card[0]) ||
        (files.panFront && files.panFront[0]);

      if (panDoc) {
        const resPan = await storageService.uploadFile(panDoc, 'kyc');
        await prisma.vendorKycDocument.upsert({
          where: { vendorId_docType: { vendorId: uid, docType: 'pan' } },
          update: {
            fileUrl: resPan.url,
            status: 'pending',
            rejectionReason: null,
            reviewedAt: null,
          },
          create: {
            id: `kyc_${uid}_pan`,
            vendorId: uid,
            docType: 'pan',
            fileUrl: resPan.url,
            status: 'pending',
          },
        });
      }

      const vendor = await prisma.vendor.update({
        where: { id: uid },
        data: { kycStatus: 'pending' },
        include: { kycDocuments: true },
      });

      return sendSuccess(res, { vendor: formatVendor(vendor) });
    } catch (err) {
      console.error('vendorVerification error:', err);
      return sendError(res, 'Failed to upload verification documents', 500, 'UPLOAD_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/onboarding/turf-verification (Step 3 - Business/Turf KYC)
   * Upserts into vendor_kyc_documents table for gst and eb_bill
   */
  async turfVerification(req, res) {
    try {
      const { uid } = req.user;
      let files = {};

      if (Array.isArray(req.files)) {
        req.files.forEach((f) => {
          if (!files[f.fieldname]) files[f.fieldname] = [];
          files[f.fieldname].push(f);
        });
      } else if (req.files && typeof req.files === 'object') {
        files = req.files;
      }

      if (files.gst && files.gst[0]) {
        const resGst = await storageService.uploadFile(files.gst[0], 'kyc');
        await prisma.vendorKycDocument.upsert({
          where: { vendorId_docType: { vendorId: uid, docType: 'gst' } },
          update: {
            fileUrl: resGst.url,
            status: 'pending',
            rejectionReason: null,
            reviewedAt: null,
          },
          create: {
            id: `kyc_${uid}_gst`,
            vendorId: uid,
            docType: 'gst',
            fileUrl: resGst.url,
            status: 'pending',
          },
        });
      }

      if (files.ebBill && files.ebBill[0]) {
        const resEb = await storageService.uploadFile(files.ebBill[0], 'kyc');
        await prisma.vendorKycDocument.upsert({
          where: { vendorId_docType: { vendorId: uid, docType: 'eb_bill' } },
          update: {
            fileUrl: resEb.url,
            status: 'pending',
            rejectionReason: null,
            reviewedAt: null,
          },
          create: {
            id: `kyc_${uid}_eb_bill`,
            vendorId: uid,
            docType: 'eb_bill',
            fileUrl: resEb.url,
            status: 'pending',
          },
        });
      }

      // Mark onboarding complete and pending Super Admin review
      const updatedVendor = await prisma.vendor.update({
        where: { id: uid },
        data: {
          turfOnboardingComplete: true,
          kycStatus: 'pending',
        },
      });

      // Update vendor's turfs to pending status
      await prisma.turf.updateMany({
        where: { vendorId: uid },
        data: { status: 'pending' },
      });

      return sendSuccess(res, {
        vendor: formatVendor(updatedVendor),
        message: 'Onboarding completed. Submitted for Super Admin approval.',
      });
    } catch (err) {
      console.error('turfVerification error:', err);
      return sendError(res, 'Failed to complete turf verification', 500, 'VERIFICATION_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/onboarding/status
   */
  async getOnboardingStatus(req, res) {
    try {
      const { uid } = req.user;

      const vendor = await prisma.vendor.findUnique({
        where: { id: uid },
        include: {
          turfs: { take: 1, orderBy: { createdAt: 'desc' } },
          kycDocuments: true,
          subscriptions: {
            where: { status: 'active', expiresAt: { gt: new Date() } },
            take: 1,
          },
        },
      });

      if (!vendor) {
        return sendError(res, 'Vendor profile not found', 404, 'NOT_FOUND');
      }

      const turf = vendor.turfs?.[0] || null;
      let turfStatus = turf?.status || (vendor.kycStatus === 'approved' ? 'active' : 'pending');

      const hasActiveSub = vendor.subscriptions && vendor.subscriptions.length > 0;
      const isCompleted = vendor.turfOnboardingComplete || !!turf || vendor.kycStatus === 'pending' || vendor.kycStatus === 'approved';

      const kycDocs = {
        aadhaarFront: null,
        aadhaarBack: null,
        pan: null,
        kycStatus: vendor.kycStatus || 'pending',
      };

      if (Array.isArray(vendor.kycDocuments)) {
        vendor.kycDocuments.forEach((doc) => {
          if (doc.docType === 'aadhaar') {
            if (typeof doc.fileUrl === 'string' && doc.fileUrl.trim().startsWith('{')) {
              try {
                const parsed = JSON.parse(doc.fileUrl);
                kycDocs.aadhaarFront = parsed.front || null;
                kycDocs.aadhaarBack = parsed.back || null;
              } catch {
                kycDocs.aadhaarFront = doc.fileUrl;
              }
            } else {
              kycDocs.aadhaarFront = doc.fileUrl;
            }
          }
          if (doc.docType === 'pan') {
            kycDocs.pan = doc.fileUrl;
          }
        });
      }

      return sendSuccess(res, {
        kycStatus: vendor.kycStatus || 'pending',
        kycDocs,
        kycDocuments: vendor.kycDocuments || [],
        turfStatus,
        status: turfStatus,
        turfOnboardingComplete: isCompleted,
        hasCompletedTurfOnboarding: isCompleted,
        turfApprovalAcknowledged: vendor.turfApprovalAcknowledged || false,
        hasActiveSubscription: hasActiveSub,
        subscription: hasActiveSub ? vendor.subscriptions[0] : (vendor.subscription || null),
        turf: turf ? {
          id: turf.id,
          name: turf.name,
          city: turf.city || '',
          location: turf.location || null,
          status: turf.status,
          reviewedAt: vendor.reviewedAt || null, // approval date = vendors.reviewed_at, set by superadmin approval
          createdAt: turf.createdAt,
        } : null,
        vendor: formatVendor(vendor),
      });
    } catch (err) {
      console.error('getOnboardingStatus error:', err);
      return sendError(res, 'Failed to fetch onboarding status', 500, 'FETCH_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/approval-ack
   */
  async acknowledgeApproval(req, res) {
    try {
      const { uid } = req.user;
      await prisma.vendor.update({
        where: { id: uid },
        data: { turfApprovalAcknowledged: true },
      });
      return sendSuccess(res, { acknowledged: true });
    } catch (err) {
      console.error('acknowledgeApproval error:', err);
      return sendError(res, 'Failed to acknowledge approval', 500, 'UPDATE_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/dashboard
   */
  async getDashboard(req, res) {
    try {
      const { uid } = req.user;
      const { turfId } = req.query;
      const cacheKey = turfId ? `vendor:dashboard:${uid}:${turfId}` : `vendor:dashboard:${uid}`;

      const cached = await cacheService.get(cacheKey);
      if (cached) {
        return sendSuccess(res, cached);
      }

      const { dateStr: todayStr } = bookingService.getKolkataTimeInfo();
      const queryOpts = { limit: 100 };
      if (turfId) queryOpts.turfId = turfId;

      const bookingsResult = await bookingService.listForVendor(uid, queryOpts);

      const allBookings = bookingsResult.items || [];
      const todayBookings = allBookings.filter((b) => b.date === todayStr);

      const todayConfirmedCount = todayBookings.filter((b) => ['confirmed', 'accepted', 'completed'].includes(b.status)).length;
      const todayRejectedCount = todayBookings.filter((b) => b.status === 'rejected').length;

      const totalRevenue = allBookings
        .filter((b) => ['confirmed', 'completed'].includes(b.status))
        .reduce((sum, b) => sum + (Number(b.amount) || 0), 0);

      const todayRevenue = todayBookings
        .filter((b) => ['confirmed', 'completed'].includes(b.status))
        .reduce((sum, b) => sum + (Number(b.amount) || 0), 0);

      const pendingRequests = allBookings.filter((b) => b.status === 'pending');
      const availableSlots = await calculateVendorTodayOpenSlots(uid, turfId);

      const payload = {
        stats: {
          totalBookings: todayBookings.length,
          todayBookingsCount: todayBookings.length,
          confirmedBookings: todayConfirmedCount,
          todayConfirmedBookings: todayConfirmedCount,
          rejectedBookings: todayRejectedCount,
          todayRejectedBookings: todayRejectedCount,
          totalRevenue,
          todayRevenue,
          pendingRequestsCount: pendingRequests.length,
          availableSlots,
          openSlots: availableSlots,
        },
        todaySchedule: todayBookings,
        recentBookings: allBookings.slice(0, 5),
      };

      await cacheService.set(cacheKey, payload, 30);

      return sendSuccess(res, payload);
    } catch (err) {
      console.error('getDashboard error:', err);
      return sendError(res, 'Failed to fetch dashboard', 500, 'FETCH_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/bookings
   */
  async getVendorBookings(req, res) {
    const { uid } = req.user;
    const { date, status, turfId, limit = 50, cursor } = req.query;

    try {
      const result = await bookingService.listForVendor(uid, {
        date,
        status,
        turfId,
        limit: Number(limit) || 50,
        cursor,
      });

      return sendPaginated(res, result.items, result.nextCursor, {
        count: result.items.length,
        bookings: result.items,
      });
    } catch (err) {
      if (err instanceof BookingError) {
        return sendError(res, err.message, err.status, err.code);
      }
      console.error('getVendorBookings error:', err);
      return sendError(res, 'Failed to fetch vendor bookings', 500, 'FETCH_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/bookings/:id
   */
  async getBookingDetail(req, res) {
    const { id } = req.params;
    const { uid } = req.user;

    try {
      const booking = await bookingService.getById(id, { includeRelations: true, needUser: true });
      if (!booking) {
        return sendError(res, 'Booking not found', 404, 'NOT_FOUND');
      }

      if (req.user.role !== 'admin' && !req.user.admin && req.user.role !== 'superadmin' && booking.vendorId !== uid) {
        return sendError(res, 'Access denied', 403, 'FORBIDDEN');
      }

      return sendSuccess(res, { booking });
    } catch (err) {
      if (err instanceof BookingError) {
        return sendError(res, err.message, err.status, err.code);
      }
      console.error('getBookingDetail error:', err);
      return sendError(res, 'Failed to fetch booking detail', 500, 'FETCH_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/bookings/:id/accept (or /reject)
   */
  async updateBookingStatus(req, res) {
    const { id } = req.params;
    const { uid } = req.user;
    let action = req.body?.action;
    if (!action) {
      action = req.originalUrl.includes('reject') ? 'reject' : 'accept';
    }

    const newStatus = (req.body?.status === 'confirmed' || action === 'accept') ? 'confirmed' : 'rejected';

    try {
      const result = await bookingService.updateStatusByVendor(id, req.user, {
        status: newStatus,
        rejectionReason: req.body?.reason || req.body?.rejectionReason,
      });

      const updatedBooking = result.booking;
      await cacheService.invalidateSlots(updatedBooking.turfId, updatedBooking.date);
      await cacheService.invalidateDashboard(uid);

      if (updatedBooking.userId) {
        (async () => {
          try {
            let turfName = updatedBooking.turfName || updatedBooking.turf?.name;
            if (!turfName && updatedBooking.turfId) {
              const turf = await prisma.turf.findUnique({ where: { id: updatedBooking.turfId } });
              turfName = turf?.name;
            }
            turfName = turfName || 'the turf';
            const timeSlot = `${updatedBooking.startTime} - ${updatedBooking.endTime}`;

            if (newStatus === 'confirmed') {
              await notificationService.sendNotification({
                recipientId: updatedBooking.userId,
                recipientRole: 'user',
                title: 'Booking Confirmed',
                body: `Your booking at ${turfName} for ${timeSlot} has been accepted.`,
                type: 'booking',
                data: {
                  bookingId: String(id),
                  turfId: String(updatedBooking.turfId || ''),
                  screen: 'BookingDetail',
                  type: 'booking',
                },
              });
            } else {
              await notificationService.sendNotification({
                recipientId: updatedBooking.userId,
                recipientRole: 'user',
                title: 'Booking Update',
                body: `Your booking request at ${turfName} for ${timeSlot} was rejected.`,
                type: 'booking',
                data: {
                  bookingId: String(id),
                  turfId: String(updatedBooking.turfId || ''),
                  screen: 'BookingDetail',
                  type: 'booking',
                },
              });
            }
          } catch (notifErr) {
            console.warn('⚠️ Non-blocking notification dispatch warning:', notifErr.message);
          }
        })();
      }

      return sendSuccess(res, {
        booking: updatedBooking,
        message: newStatus === 'confirmed' ? 'Booking accepted successfully' : 'Booking rejected successfully',
      });
    } catch (err) {
      if (err instanceof BookingError) {
        return sendError(res, err.message, err.status, err.code);
      }
      console.error('updateBookingStatus error:', err);
      return sendError(res, 'Failed to update booking status', 500, 'UPDATE_FAILED');
    }
  },

  /**
   * PATCH /api/v1/vendor/turf/:turfId/slots
   * Block/unblock slots and price overrides for a date in slot_overrides table
   */
  async updateSlotOverrides(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;
      const { date, blockedSlots, priceOverrides } = req.body;

      if (!date) {
        return sendError(res, 'Date is required', 400, 'DATE_REQUIRED');
      }

      // Verify turf ownership
      const turf = await prisma.turf.findUnique({ where: { id: turfId } });
      if (!turf) {
        return sendError(res, 'Turf not found', 404, 'NOT_FOUND');
      }
      if (turf.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied: You do not own this turf', 403, 'FORBIDDEN');
      }

      const parsed = slotOverrideSchema.parse({ blockedSlots, priceOverrides });

      await prisma.slotOverride.upsert({
        where: { turfId_date: { turfId, date } },
        update: {
          blockedSlots: parsed.blockedSlots || [],
          priceOverrides: parsed.priceOverrides || {},
        },
        create: {
          turfId,
          date,
          blockedSlots: parsed.blockedSlots || [],
          priceOverrides: parsed.priceOverrides || {},
        },
      });

      await cacheService.invalidateSlots(turfId, date);

      return sendSuccess(res, { message: 'Slot overrides updated successfully', date });
    } catch (err) {
      console.error('updateSlotOverrides error:', err);
      return sendError(res, err.message || 'Failed to update slot overrides', 400, 'UPDATE_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/reviews
   */
  async getVendorReviews(req, res) {
    try {
      const { uid } = req.user;

      const turfs = await prisma.turf.findMany({
        where: { vendorId: uid },
        select: { id: true },
      });

      const turfIds = turfs.map((t) => t.id);

      const reviews = await prisma.review.findMany({
        where: { turfId: { in: turfIds } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      });

      const populated = reviews.map((r) => ({
        id: r.id,
        _id: r.id,
        bookingId: r.bookingId,
        turfId: r.turfId,
        userId: r.userId,
        userName: r.userName,
        userPhoto: r.userPhoto,
        rating: r.rating,
        comment: r.comment,
        hidden: r.hidden,
        createdAt: r.createdAt,
        user: {
          name: r.userName,
          avatar: r.userPhoto,
        },
      }));

      const total = populated.length;
      const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      let sum = 0;
      populated.forEach((r) => {
        const star = Math.min(5, Math.max(1, Math.round(Number(r.rating) || 5)));
        counts[star] = (counts[star] || 0) + 1;
        sum += Number(r.rating) || 5;
      });
      const avgRating = total > 0 ? Number((sum / total).toFixed(1)) : 0.0;

      return sendSuccess(res, {
        reviews: populated,
        ratingSummary: {
          avgRating,
          totalReviews: total,
          breakdown: counts,
        },
      });
    } catch (err) {
      console.error('getVendorReviews error:', err);
      return sendError(res, 'Failed to fetch reviews', 500, 'FETCH_FAILED');
    }
  },

  /**
   * DELETE /api/v1/vendor/reviews/:id
   */
  async deleteReview(req, res) {
    try {
      const { id } = req.params;
      const { uid } = req.user;

      const review = await prisma.review.findUnique({
        where: { id },
        include: { turf: true },
      });

      if (!review) {
        return sendError(res, 'Review not found', 404, 'NOT_FOUND');
      }

      if (review.turf?.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied', 403, 'FORBIDDEN');
      }

      await prisma.review.delete({ where: { id } });

      // Recalculate turf rating
      if (review.turfId) {
        const agg = await prisma.review.aggregate({
          where: { turfId: review.turfId },
          _avg: { rating: true },
          _count: { rating: true },
        });

        const newCount = agg._count.rating || 0;
        const newAvg = newCount > 0 && agg._avg.rating ? Number(agg._avg.rating.toFixed(1)) : 0.0;

        await prisma.turf.update({
          where: { id: review.turfId },
          data: {
            ratingAvg: newAvg,
            reviewsCount: newCount,
          },
        });
      }

      return sendSuccess(res, { id, message: 'Review deleted successfully' });
    } catch (err) {
      console.error('deleteReview error:', err);
      return sendError(res, 'Failed to delete review', 500, 'DELETE_FAILED');
    }
  },

  /**
   * PATCH /api/v1/vendor/reviews/:id/hide
   */
  async toggleReviewVisibility(req, res) {
    try {
      const { id } = req.params;
      const { uid } = req.user;

      const review = await prisma.review.findUnique({
        where: { id },
        include: { turf: true },
      });

      if (!review) {
        return sendError(res, 'Review not found', 404, 'NOT_FOUND');
      }

      if (review.turf?.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied', 403, 'FORBIDDEN');
      }

      const updated = await prisma.review.update({
        where: { id },
        data: { hidden: !review.hidden },
      });

      return sendSuccess(res, { review: updated });
    } catch (err) {
      console.error('toggleReviewVisibility error:', err);
      return sendError(res, 'Failed to toggle review visibility', 500, 'UPDATE_FAILED');
    }
  },


  /**
   * GET /api/v1/vendor/turfs
   */
  async getMyTurfs(req, res) {
    try {
      const { uid } = req.user;
      const turfs = await prisma.turf.findMany({
        where: { vendorId: uid },
        orderBy: { createdAt: 'desc' },
      });
      return sendSuccess(res, { turfs: turfs.map(formatTurf) });
    } catch (err) {
      console.error('getMyTurfs error:', err);
      return sendError(res, 'Failed to fetch vendor turfs', 500, 'FETCH_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/turfs
   * Add a new turf
   */
  async addTurf(req, res) {
    try {
      const { uid } = req.user;
      let data = req.body;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { }
      }

      const sportTypes = data.sports || data.sportTypes || ['Football'];
      const amenities = data.amenities || data.facilities || [];
      const address = data.location?.address || data.address || '';
      const city = data.location?.city || data.city || 'Chennai';
      const state = data.location?.state || data.state || 'Tamil Nadu';
      const baseRate = Number(data.pricePerHour || data.price || data.pricing?.baseRate || 800);

      const openTime = data.operatingHours?.open || data.openTime || '06:00';
      const closeTime = data.operatingHours?.close || data.closeTime || '22:00';

      const turfId = `turf_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      const turf = await prisma.turf.create({
        data: {
          id: turfId,
          name: data.name || 'New Turf',
          vendorId: uid,
          description: data.description || '',
          sports: sportTypes,
          pricePerHour: baseRate,
          courtCount: Number(data.courtCount || data.numberOfCourts || 1),
          location: data.location || { address, city, state },
          city,
          lat: data.geo?.lat || data.location?.lat ? Number(data.geo?.lat || data.location?.lat) : null,
          lng: data.geo?.lng || data.location?.lng ? Number(data.geo?.lng || data.location?.lng) : null,
          slotConfig: {
            openTime,
            closeTime,
            slotDurationMins: Number(data.slotDurationMins) || 60,
            ...(() => {
              const h = cancellationPolicy.normalizeHours(data.cancellationHours);
              return h === null || h === undefined ? {} : { cancellationHours: h };
            })(),
          },
          images: Array.isArray(data.images) ? data.images : [],
          amenities,
          status: 'active',
          ratingAvg: 0.0,
          reviewsCount: 0,
        },
      });

      await cacheService.del(`turf:${turf.id}`);
      await cacheService.invalidatePattern('turf*');
      await cacheService.invalidateDashboard(uid);

      return sendSuccess(res, { turf: formatTurf(turf), message: 'Turf added successfully' }, 201);
    } catch (err) {
      console.error('addTurf error:', err);
      return sendError(res, 'Failed to add turf', 500, 'ADD_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/turfs/:turfId
   */
  async getTurfById(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;

      const turf = await prisma.turf.findUnique({
        where: { id: turfId },
      });

      if (!turf) {
        return sendError(res, 'Turf not found', 404, 'NOT_FOUND');
      }

      if (turf.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied: You do not own this turf', 403, 'FORBIDDEN');
      }

      return sendSuccess(res, { turf: formatTurf(turf) });
    } catch (err) {
      console.error('getTurfById error:', err);
      return sendError(res, 'Failed to fetch turf', 500, 'FETCH_FAILED');
    }
  },

  /**
   * PUT /api/v1/vendor/turfs/:turfId
   * Accepts JSON or multipart (logo + images files).
   */
  async updateTurf(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;

      const existing = await prisma.turf.findUnique({ where: { id: turfId } });
      if (!existing) {
        return sendError(res, 'Turf not found', 404, 'NOT_FOUND');
      }

      if (existing.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied: You do not own this turf', 403, 'FORBIDDEN');
      }

      let data = req.body || {};
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = {}; }
      }

      const files = (req.files && !Array.isArray(req.files)) ? req.files : {};
      const updateData = {};

      // ---- Basic info ----
      if (data.name) updateData.name = String(data.name).trim();
      if (data.description !== undefined) updateData.description = data.description;
      if (data.city) updateData.city = String(data.city).trim();

      const pin = data.pinCode ?? data.pincode;
      const newLocation = parseJsonValue(data.location);
      const hasLocationInput =
        data.address !== undefined || pin !== undefined || data.city ||
        (newLocation && typeof newLocation === 'object');

      if (hasLocationInput) {
        const prevLocation = (existing.location && typeof existing.location === 'object') ? existing.location : {};
        updateData.location = {
          ...prevLocation,
          ...((newLocation && typeof newLocation === 'object') ? newLocation : {}),
          ...(data.address !== undefined ? { address: String(data.address).trim() } : {}),
          ...(pin !== undefined ? { pincode: String(pin).trim() } : {}),
          ...(data.city ? { city: String(data.city).trim() } : {}),
        };
      }

      // ---- Sports & amenities ----
      const rawSports = data.sports || data.selectedSports || data.sportTypes;
      if (rawSports) {
        const sportsArr = toArrayValue(rawSports);
        if (sportsArr.length >= 0) updateData.sports = sportsArr;
      }

      const rawAmenities = data.amenities || data.selectedAmenities;
      if (rawAmenities) {
        updateData.amenities = toArrayValue(rawAmenities);
      }

      if (data.courtCount !== undefined) updateData.courtCount = Number(data.courtCount);

      // ---- Timing & pricing (stored inside slotConfig JSON, no schema change) ----
      const prevCfg = (existing.slotConfig && typeof existing.slotConfig === 'object') ? existing.slotConfig : {};
      const incomingCfg = parseJsonValue(data.slotConfig);
      const cfg = { ...prevCfg, ...((incomingCfg && typeof incomingCfg === 'object') ? incomingCfg : {}) };
      let cfgChanged = Boolean(incomingCfg && typeof incomingCfg === 'object');

      if (data.openingTime) { cfg.openTime = to24h(data.openingTime); cfgChanged = true; }
      if (data.closingTime) {
        cfg.closeTime = to24h(data.closingTime);
        if (cfg.closeTime === '00:00') cfg.closeTime = '24:00'; // midnight closing
        cfgChanged = true;
      }
      const duration = toNumberOrUndefined(data.slotDuration ?? data.slotDurationMins);
      if (duration) { cfg.slotDurationMins = duration; cfgChanged = true; }

      // Base price is REQUIRED (> 0). Evening / weekend / weekend-evening / ball add-on are OPTIONAL:
      // sending a blank / null / 0 clears that price, and the turf falls back to the base price.
      const baseRaw = data.basePrice ?? data.pricePerHour ?? data.price;
      const baseInput = toNumberOrUndefined(baseRaw);
      if (baseRaw !== undefined && !(baseInput > 0)) {
        return sendError(res, 'Base price is required and must be greater than 0', 400, 'INVALID_BASE_PRICE');
      }
      const optionalPrices = {
        evening: 'eveningPrice',
        weekend: 'weekendPrice',
        weekendEvening: 'weekendEveningPrice',
        ball: 'ballPrice',
      };
      const pricing = { ...((cfg.pricing && typeof cfg.pricing === 'object') ? cfg.pricing : {}) };
      let pricingTouched = false;
      if (baseInput !== undefined) {
        pricing.base = baseInput;
        updateData.pricePerHour = baseInput;
        pricingTouched = true;
      }
      Object.entries(optionalPrices).forEach(([key, field]) => {
        if (data[field] === undefined) return; // not sent -> leave as is
        const n = toNumberOrUndefined(data[field]);
        if (n > 0) pricing[key] = n; else delete pricing[key];
        pricingTouched = true;
      });
      if (pricingTouched) {
        cfg.pricing = pricing;
        cfgChanged = true;
      }

      // Cancellation window (hours before slot start). null = default, 0 = no cancellation.
      if (data.cancellationHours !== undefined) {
        const hrs = cancellationPolicy.normalizeHours(data.cancellationHours);
        if (hrs === undefined) {
          return sendError(res, `Cancellation hours must be between 0 and ${cancellationPolicy.MAX_HOURS}`, 400, 'INVALID_CANCELLATION_HOURS');
        }
        if (hrs === null) delete cfg.cancellationHours; else cfg.cancellationHours = hrs;
        cfgChanged = true;
      }
      if (cfgChanged) updateData.slotConfig = cfg;

      // ---- Photos: cover logo + gallery ----
      if (files.logo && files.logo[0]) {
        const up = await storageService.uploadFile(files.logo[0], 'turfs');
        updateData.logo = up.url;
      } else if (typeof data.logo === 'string' && /^https?:/i.test(data.logo)) {
        updateData.logo = data.logo;
      }

      const uploadedImages = [];
      for (const f of (files.images || [])) {
        const up = await storageService.uploadFile(f, 'turfs');
        uploadedImages.push(up.url);
      }
      if (uploadedImages.length > 0 || data.images !== undefined || data.existingImages !== undefined) {
        const keep = data.existingImages !== undefined ? toArrayValue(data.existingImages) : toArrayValue(data.images);
        updateData.images = [...keep, ...uploadedImages];
      }

      const updated = await prisma.turf.update({
        where: { id: turfId },
        data: updateData,
      });

      await cacheService.del(`turf:${turfId}`);
      await cacheService.del('turfs_meta_locations');
      await cacheService.invalidatePattern('turf*');
      await cacheService.invalidatePattern('*nearby*');
      await cacheService.invalidatePattern('*featured*');
      await cacheService.invalidateDashboard(uid);

      return sendSuccess(res, { turf: formatTurf(updated) });
    } catch (err) {
      console.error('updateTurf error:', err);
      return sendError(res, 'Failed to update turf', 500, 'UPDATE_FAILED');
    }
  },

  /**
   * DELETE /api/v1/vendor/turfs/:turfId
   * Refuse delete if turf has existing bookings
   */
  async deleteTurf(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;

      const existing = await prisma.turf.findUnique({ where: { id: turfId } });
      if (!existing) {
        return sendError(res, 'Turf not found', 404, 'NOT_FOUND');
      }

      if (existing.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied: You do not own this turf', 403, 'FORBIDDEN');
      }

      const isReset = req.query.resetData === 'true' || req.body?.resetData === true;
      const bookingCount = await prisma.booking.count({
        where: { turfId },
      });

      if (bookingCount > 0 && !isReset) {
        return sendError(
          res,
          `Cannot delete turf with ${bookingCount} existing booking(s). Please reset data or suspend it instead.`,
          400,
          'TURF_HAS_BOOKINGS',
          { bookingCount }
        );
      }

      await prisma.$transaction(async (tx) => {
        // 1. Delete payments for bookings belonging to this turf
        await tx.payment.deleteMany({
          where: { booking: { turfId } },
        });

        // 2. Delete bookings for this turf
        await tx.booking.deleteMany({
          where: { turfId },
        });

        // 3. Delete slot overrides
        await tx.slotOverride.deleteMany({
          where: { turfId },
        });

        // 4. Delete reviews
        await tx.review.deleteMany({
          where: { turfId },
        });

        // 5. Delete wishlist items
        await tx.wishlistItem.deleteMany({
          where: { turfId },
        });

        // 6. Detach matches
        await tx.match.updateMany({
          where: { turfId },
          data: { turfId: null },
        });

        // 7. Delete the turf itself
        await tx.turf.delete({
          where: { id: turfId },
        });

        // 8. Reset vendor onboarding & approval acknowledgement
        await tx.vendor.update({
          where: { id: existing.vendorId },
          data: {
            turfOnboardingComplete: false,
            turfApprovalAcknowledged: false,
          },
        });
      });

      await cacheService.del(`turf:${turfId}`);
      await cacheService.invalidatePattern(`*${turfId}*`);
      await cacheService.invalidatePattern('turf*');
      await cacheService.invalidateDashboard(uid);
      if (existing.vendorId !== uid) {
        await cacheService.invalidateDashboard(existing.vendorId);
      }

      return sendSuccess(res, { message: 'Turf and all data deleted and reset successfully', turfId });
    } catch (err) {
      console.error('deleteTurf error:', err);
      return sendError(res, 'Failed to delete turf', 500, 'DELETE_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/turfs/:turfId/slots/calendar
   */
  async getSlotCalendar(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;
      const { date } = req.query;
      const dateStr = date || new Date().toISOString().split('T')[0];

      let turf = null;
      if (turfId && turfId !== 'undefined' && turfId !== 'null') {
        turf = await prisma.turf.findUnique({ where: { id: turfId } });
      }
      if (!turf) {
        turf = await prisma.turf.findFirst({ where: { vendorId: uid } });
      }

      if (!turf) {
        return sendError(res, 'No turf found for this vendor', 404, 'NOT_FOUND');
      }

      const open = turf.slotConfig?.openTime || '06:00';
      const close = turf.slotConfig?.closeTime || '23:00';
      const duration = Number(turf.slotConfig?.slotDurationMins) || 60;

      let bookedSlots = [];
      try {
        bookedSlots = await bookingService.activeForSlot(turf.id, dateStr);
      } catch (err) {
        console.warn('activeForSlot check:', err.message);
      }

      let blocked = [];
      try {
        const override = await prisma.slotOverride.findUnique({
          where: { turfId_date: { turfId: turf.id, date: dateStr } },
        });
        if (override && Array.isArray(override.blockedSlots)) {
          blocked = override.blockedSlots;
        }
      } catch (err) {
        console.warn('Error reading slot overrides:', err.message);
      }

      const [openH = 6, openM = 0] = String(open).split(':').map(Number);
      const [closeH = 23, closeM = 0] = String(close).split(':').map(Number);
      const startMin = (isNaN(openH) ? 6 : openH) * 60 + (isNaN(openM) ? 0 : openM);
      const endMin = (isNaN(closeH) ? 23 : closeH) * 60 + (isNaN(closeM) ? 0 : closeM);

      const slots = [];
      let available = 0, requested = 0, booked = 0, frozen = 0;

      for (let m = startMin; m < endMin; m += duration) {
        const sH = String(Math.floor(m / 60)).padStart(2, '0');
        const sM = String(m % 60).padStart(2, '0');
        const eH = String(Math.floor((m + duration) / 60)).padStart(2, '0');
        const eM = String((m + duration) % 60).padStart(2, '0');
        const startTime = `${sH}:${sM}`;
        const endTime = `${eH}:${eM}`;
        const slotKey = `${startTime}-${endTime}`;

        let status = 'available';
        const b = bookedSlots.find((x) => {
          const xEnd = x.endTime || `${String(Number(x.startTime.split(':')[0]) + 1).padStart(2, '0')}:${x.startTime.split(':')[1] || '00'}`;
          return x.startTime < endTime && xEnd > startTime;
        });
        if (b) {
          status = b.bookingStatus === 'confirmed' ? 'booked' : 'requested';
        } else if (blocked.includes(startTime) || blocked.includes(slotKey)) {
          status = 'frozen';
        }

        if (status === 'available') available++;
        if (status === 'requested') requested++;
        if (status === 'booked') booked++;
        if (status === 'frozen') frozen++;

        slots.push({
          startTime,
          endTime,
          status,
          bookingId: b?.bookingId || null,
        });
      }

      return sendSuccess(res, {
        turfId: turf.id,
        date: dateStr,
        slots,
        counts: { available, requested, booked, frozen, total: slots.length },
      });
    } catch (err) {
      console.error('getSlotCalendar error:', err);
      return sendError(res, 'Failed to fetch slot calendar', 500, 'FETCH_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/turfs/:turfId/slots/freeze
   */
  async freezeSlot(req, res) {
    try {
      const { turfId } = req.params;
      const { uid } = req.user;
      const { date, startTime, action } = req.body;
      const dateStr = date || new Date().toISOString().split('T')[0];

      const turf = await prisma.turf.findUnique({ where: { id: turfId } });
      if (!turf) {
        return sendError(res, 'Turf not found', 404, 'NOT_FOUND');
      }
      if (turf.vendorId !== uid && !req.user.admin && req.user.role !== 'superadmin') {
        return sendError(res, 'Access denied', 403, 'FORBIDDEN');
      }

      const isBlockAll = action === 'freeze_all' || action === 'block_all';
      const isUnblockAll = action === 'unfreeze_all' || action === 'unblock_all';
      const isUnblock = action === 'unfreeze' || action === 'unblock';

      if (isBlockAll || isUnblockAll) {
        const blocked = [];
        if (isBlockAll) {
          const open = turf.slotConfig?.openTime || '06:00';
          const close = turf.slotConfig?.closeTime || '23:00';
          const duration = Number(turf.slotConfig?.slotDurationMins) || 60;
          const [openH = 6, openM = 0] = String(open).split(':').map(Number);
          const [closeH = 23, closeM = 0] = String(close).split(':').map(Number);
          for (let m = openH * 60 + openM; m < closeH * 60 + closeM; m += duration) {
            blocked.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
          }
        }
        await prisma.slotOverride.upsert({
          where: { turfId_date: { turfId, date: dateStr } },
          update: { blockedSlots: blocked },
          create: { turfId, date: dateStr, blockedSlots: blocked, priceOverrides: {} },
        });
      } else if (startTime) {
        // One SQL statement per change. The app sends many of these at the same
        // moment ("Block All"), and read-then-save made them overwrite each other.
        const slot = String(startTime);
        if (isUnblock) {
          const slotKey = `${slot}-${req.body.endTime || ''}`;
          await prisma.$executeRaw`
            UPDATE slot_overrides
            SET blocked_slots = (COALESCE(blocked_slots, '[]'::jsonb) - ${slot}::text) - ${slotKey}::text,
                updated_at = now()
            WHERE turf_id = ${turfId} AND date = ${dateStr}`;
        } else {
          await prisma.$executeRaw`
            INSERT INTO slot_overrides (turf_id, date, blocked_slots, price_overrides, updated_at)
            VALUES (${turfId}, ${dateStr}, jsonb_build_array(${slot}::text), '{}'::jsonb, now())
            ON CONFLICT (turf_id, date) DO UPDATE
            SET blocked_slots = (COALESCE(slot_overrides.blocked_slots, '[]'::jsonb) - ${slot}::text)
                                || jsonb_build_array(${slot}::text),
                updated_at = now()`;
        }
      }

      await cacheService.invalidateSlots(turfId, dateStr);
      await cacheService.del(`vendor:dashboard:${uid}`);

      return sendSuccess(res, {
        date: dateStr,
        startTime,
        status: isUnblock || isUnblockAll ? 'available' : 'frozen',
      });
    } catch (err) {
      console.error('freezeSlot error:', err);
      return sendError(res, 'Failed to freeze/unfreeze slot', 500, 'UPDATE_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/turfs/:turfId/slots
   */
  async addSlot(req, res) {
    const { turfId } = req.params;
    const turf = await prisma.turf.findUnique({ where: { id: turfId } });
    return sendSuccess(res, { turf: formatTurf(turf) });
  },

  /**
   * DELETE /api/v1/vendor/turfs/:turfId/slots/:slotId
   */
  async deleteSlot(req, res) {
    const { turfId } = req.params;
    const turf = await prisma.turf.findUnique({ where: { id: turfId } });
    return sendSuccess(res, { turf: formatTurf(turf) });
  },

  /**
   * GET /api/v1/vendor/reports/issue-types
   */
  async getIssueTypes(req, res) {
    const issueTypes = [
      'Payment Issue',
      'Booking Issue',
      'Technical Issue',
      'Turf Listing Issue',
      'Subscription Issue',
      'Other',
    ];
    return sendSuccess(res, { issueTypes });
  },

  /**
   * POST /api/v1/vendor/reports or /api/v1/vendor/report-issue
   */
  async reportIssue(req, res) {
    try {
      const { uid } = req.user;
      const { issueType, description } = req.body;

      if (!description || !description.trim()) {
        return sendError(res, 'Description is required', 400, 'VALIDATION_ERROR');
      }

      // Prevent duplicate issue tickets within a 60-second window
      const cleanDesc = description.trim();
      const recentReport = await prisma.report.findFirst({
        where: {
          vendorId: uid,
          issueType: issueType || 'Other',
          description: cleanDesc,
          createdAt: {
            gte: new Date(Date.now() - 60000),
          },
        },
      });

      if (recentReport) {
        return sendSuccess(res, { report: recentReport }, 200);
      }

      const reportId = `TKT-${Date.now()}`;
      const report = await prisma.report.create({
        data: {
          id: reportId,
          vendorId: uid,
          issueType: issueType || 'Other',
          category: issueType || 'General Issue',
          description: description.trim(),
          status: 'open',
        },
      });

      return sendSuccess(res, { report }, 201);
    } catch (err) {
      console.error('reportIssue error:', err);
      return sendError(res, 'Failed to submit report', 500, 'REPORT_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/reports
   */
  async getMyReports(req, res) {
    try {
      const { uid } = req.user;
      const reports = await prisma.report.findMany({
        where: { vendorId: uid },
        orderBy: { createdAt: 'desc' },
      });
      return sendSuccess(res, { reports });
    } catch (err) {
      console.error('getMyReports error:', err);
      return sendError(res, 'Failed to fetch reports', 500, 'FETCH_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/bank-details
   */
  async getBankDetails(req, res) {
    try {
      const { uid } = req.user;
      const doc = await prisma.document.findUnique({
        where: {
          collection_id: {
            collection: 'payout_vendor',
            id: String(uid),
          },
        },
      });

      return sendSuccess(res, {
        bankDetails: doc?.data || {
          accountHolderName: '',
          accountNumber: '',
          ifscCode: '',
          upiId: '',
        },
      });
    } catch (err) {
      console.error('getBankDetails error:', err);
      return sendError(res, 'Failed to fetch bank details', 500, 'FETCH_FAILED');
    }
  },

  /**
   * POST /api/v1/vendor/bank-details
   */
  async updateBankDetails(req, res) {
    try {
      const { uid } = req.user;
      const { accountHolderName, accountNumber, ifscCode, upiId } = req.body;

      if (!accountHolderName || !accountNumber || !ifscCode) {
        return sendError(res, 'Account Holder Name, Account Number, and IFSC Code are required', 400, 'MISSING_FIELDS');
      }

      const bankData = {
        accountHolderName: String(accountHolderName).trim(),
        accountNumber: String(accountNumber).trim(),
        ifscCode: String(ifscCode).trim().toUpperCase(),
        upiId: upiId ? String(upiId).trim() : '',
        updatedAt: new Date().toISOString(),
      };

      await prisma.document.upsert({
        where: {
          collection_id: {
            collection: 'payout_vendor',
            id: String(uid),
          },
        },
        update: {
          data: bankData,
          updatedAt: new Date(),
        },
        create: {
          collection: 'payout_vendor',
          id: String(uid),
          data: bankData,
        },
      });

      return sendSuccess(res, {
        message: 'Bank & Payout details updated successfully',
        bankDetails: bankData,
      });
    } catch (err) {
      console.error('updateBankDetails error:', err);
      return sendError(res, 'Failed to update bank details', 500, 'UPDATE_FAILED');
    }
  },

  /**
   * GET /api/v1/vendor/payments
   * Fetch payment and payout transactions for vendor
   */
  async getVendorPayments(req, res) {
    const { uid } = req.user;
    try {
      const payments = await prisma.payment.findMany({
        where: {
          OR: [
            { vendorId: uid },
            { booking: { vendorId: uid } },
          ],
        },
        include: {
          booking: {
            select: {
              bookingId: true,
              turfName: true,
              bookingDate: true,
              startTime: true,
              endTime: true,
              paymentStatus: true,
              userId: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });

      const formatted = payments.map((p) => ({
        id: p.id,
        purpose: p.purpose,
        bookingId: p.bookingId,
        amount: Number(p.amount),
        currency: p.currency,
        status: p.status,
        razorpayOrderId: p.razorpayOrderId,
        razorpayPaymentId: p.razorpayPaymentId,
        createdAt: p.createdAt,
        turfName: p.booking?.turfName || 'Turf Booking',
        bookingDate: p.booking?.bookingDate || null,
      }));

      return sendSuccess(res, { payments: formatted, count: formatted.length });
    } catch (err) {
      console.error('getVendorPayments error:', err);
      return sendError(res, 'Failed to fetch vendor payments', 500, 'FETCH_FAILED');
    }
  },
};

module.exports = vendorController;