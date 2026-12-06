import mongoose, { HydratedDocument, Types } from 'mongoose';
import { JwtPayload } from 'jsonwebtoken';
import AppError from '../../errors/AppError';
import { Booking } from './booking.model';
import { Packages } from '../packages/packages.model';
import {
  IBookingRequest,
  TBooking,
  TBookingRequestParty,
} from './booking.interface';
import { TWeekDay } from '../packages/packages.interface';
import QueryBuilder from '../../builder/QueryBuilder';
import { bookingSearchableFields } from './booking.constant';
import { NotificationServices } from '../notification/notification.service';
import { ModeType } from '../notification/notification.interface';
import {
  generateBookingId,
  getSlotTimeStatus,
  getWeekDay,
  isTimeOverlapping,
  parseTimeToMinutes,
  toCalendarDate,
  validateTeamMemberForBooking,
} from './booking.utils';
import { TeamMember } from '../teamMember/teamMember.model';
import { sendEmail } from '../../utils/sendEmail';
import {
  bookingCancelledTemplate,
  bookingReceivedTemplate,
  bookingRequestNoticeTemplate,
  memberAssignedTemplate,
  requestApprovedTemplate,
  requestRejectedTemplate,
  requestSubmittedTemplate,
  serviceCompletedTemplate,
} from './booking.emailTemplates';
import { Vendor } from '../vendor/vendor.model';

const createBookingIntoDB = async (payload: TBooking) => {
  const { service, serviceItemId, time } = payload;

  // The booking is for a calendar day; keep just that, whatever the client sent
  const date = toCalendarDate(payload.date);
  payload.date = date;

  if (typeof time !== 'string' || !time.includes(' - ')) {
    throw new AppError(400, 'Invalid time slot');
  }

  // 0. Assign backend-specific booking id
  payload.bookingId = generateBookingId();

  // 1️⃣ Validate service ObjectId
  if (!Types.ObjectId.isValid(service))
    throw new AppError(400, 'Invalid service ID');

  // 2️⃣ Fetch service (moved up — need vendor timezone before date validation)
  const serviceData = await Packages.findById(service).lean();
  if (!serviceData) {
    throw new AppError(404, 'Service not found');
  }

  const vendorData = await Vendor.findById(serviceData.vendor).lean();

  // 3️⃣ Past date & time validation, on the vendor's own clock.
  // A same-day slot is fine as long as its start time is still ahead.
  const [slotStartStr, slotEndStr] = time.split(' - ');
  const slotStatus = getSlotTimeStatus(date, time, vendorData?.timeZone);

  if (slotStatus === 'past_date') {
    throw new AppError(400, 'Cannot book a past date');
  }

  if (slotStatus === 'past_time') {
    throw new AppError(400, 'Cannot book a time slot that has already passed');
  }

  // 4️⃣ Check day schedule
  const dayOfWeek = getWeekDay(date) as TWeekDay;

  const schedule = serviceData.availability?.weeklySchedule?.[dayOfWeek];
  if (!schedule?.enabled) {
    throw new AppError(400, 'Service not available on this day');
  }

  // 5️⃣ Validate slot within schedule
  const slotStartMin = parseTimeToMinutes(slotStartStr);
  const slotEndMin = parseTimeToMinutes(slotEndStr);
  const scheduleStart = parseTimeToMinutes(schedule.startTime);
  const scheduleEnd = parseTimeToMinutes(schedule.endTime);

  if (slotStartMin < scheduleStart || slotEndMin > scheduleEnd) {
    throw new AppError(400, 'Selected time is outside service working hours');
  }

  const userExistingBookings = await Booking.find({
    user: payload.user,
    date,
    status: { $ne: 'cancelled' },
  }).lean();

  const conflictingBooking = userExistingBookings.find((b) =>
    isTimeOverlapping(b.time, time),
  );

  if (conflictingBooking) {
    throw new AppError(
      409,
      `Just a heads up — you already have "${conflictingBooking.serviceName}" booked at this time (${conflictingBooking.time}). Please pick a different slot.`,
    );
  }

  // 6️⃣ Check slot availability based on resource capacity (overlap-aware)
  const totalMembers = await TeamMember.countDocuments({
    vendor: serviceData.vendor,
    role: 'team_member',
    isActive: true,
    isDeleted: false,
  });

  const effectiveCapacity = totalMembers > 0 ? totalMembers : 1;

  const allBookingsOnDate = await Booking.find({
    service,
    serviceItemId,
    date,
    status: { $ne: 'cancelled' },
  }).lean();

  if (payload.assignedToMember) {
    const memberConflict = allBookingsOnDate.some(
      (b) =>
        b.assignedToMember?.toString() ===
          payload.assignedToMember?.toString() &&
        isTimeOverlapping(b.time, time),
    );

    if (memberConflict) {
      throw new AppError(
        409,
        'This team member is already booked for this time slot',
      );
    }
  } else {
    const overlappingCount = allBookingsOnDate.filter((b) =>
      isTimeOverlapping(b.time, time),
    ).length;

    if (overlappingCount >= effectiveCapacity) {
      throw new AppError(409, 'This time slot is fully booked');
    }
  }

  // 7️⃣ Validate assigned team member (ownership, active status, double-check)
  if (payload.assignedToMember) {
    await validateTeamMemberForBooking(
      serviceData.vendor as string,
      payload.assignedToMember.toString(),
      date,
      time,
    );
  }

  // 7️⃣ Create booking
  const booking = await Booking.create(payload);

  // 8️⃣ Send personal notifications
  await NotificationServices.insertNotificationIntoDB({
    receiver: booking.user,
    message: '🕓 Booking Received — Payment Pending',
    description: `Your booking for "${serviceData.name}" on ${date} at ${time} has been received and your slot is reserved. Please complete payment soon to confirm it.`,
    reference: booking._id,
    model_type: ModeType.Booking,
  });

  await NotificationServices.insertNotificationIntoDB({
    receiver: booking.vendor,
    message: '📅 New Booking Request — Awaiting Payment',
    description: `A new booking request for "${serviceData.name}" has been made for ${date} at ${time}. It will remain pending until the customer completes payment.`,
    reference: booking._id,
    model_type: ModeType.Booking,
  });

  // 🔔 Notify assigned team member (if selected during booking)
  if (booking.assignedToMember) {
    const assignedMember = await TeamMember.findById(booking.assignedToMember);

    if (assignedMember?.user) {
      await NotificationServices.insertNotificationIntoDB({
        receiver: assignedMember.user,
        message: '📅 You’ve Been Selected for a New Appointment',
        description: `${booking.name} selected you for "${serviceData.name}" on ${date} at ${time}. Please review your upcoming appointment.`,
        reference: booking._id,
        model_type: ModeType.Booking,
      });
    }
  }

  // 9️⃣ Send confirmation email to customer
  const bookingDate = new Date(booking.date).toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const year = new Date().getFullYear();

  await sendEmail(
    booking.email,
    `📋 Booking Received — ${serviceData.name} (Payment Required)`,
    bookingReceivedTemplate(booking, serviceData.name, bookingDate, time, year),
  );

  return booking;
};

const getAllBookingByVendorFromDB = async (query: Record<string, unknown>) => {
  const { vendor, requestType, ...filters } = query;

  if (!vendor || !mongoose.Types.ObjectId.isValid(vendor as string)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  let bookingQuery = Booking.find({ vendor, isDeleted: false })
    .populate({
      path: 'vendor',
      select: 'businessName email phone',
    })
    .populate({
      path: 'service',
      select: 'name images price serviceId',
    });

  // ✅ Custom filter for booking request type (cancel | reschedule)
  if (requestType && ['cancel', 'reschedule'].includes(requestType as string)) {
    bookingQuery = bookingQuery.find({ 'request.type': requestType });
  }

  const queryBuilder = new QueryBuilder(bookingQuery, filters)
    .search(bookingSearchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await queryBuilder.countTotal();
  const result = await queryBuilder.modelQuery;

  return { meta, result };
};

const getBookingAppointmentsFromDB = async (query: Record<string, unknown>) => {
  const { vendor, date, ...filters } = query;

  if (!vendor || !mongoose.Types.ObjectId.isValid(vendor as string)) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  const bookingQuery: any = { vendor, isDeleted: false };

  if (date) {
    bookingQuery.date = date;
  }

  // Apply other dynamic filters
  Object.assign(bookingQuery, filters);

  const bookings = await Booking.find(bookingQuery)
    .sort({ date: -1 })
    .populate({
      path: 'vendor',
      select: 'businessName email phone',
    })
    .populate({
      path: 'service',
      select: 'name images price serviceId',
    })
    .populate({
      path: 'assignedToMember',
      select: 'firstName lastName email phone image speciality',
    });

  return bookings;
};

const getBookingsByAssignedMember = async (query: Record<string, unknown>) => {
  const { userId, date, ...filters } = query;

  const teamMember = await TeamMember.findOne({ user: userId });
  const assignedToMember = teamMember?._id;

  if (
    !assignedToMember ||
    !mongoose.Types.ObjectId.isValid(assignedToMember as string)
  ) {
    throw new AppError(400, 'Invalid Vendor ID');
  }

  // Base query
  const bookingQuery: any = { assignedToMember, isDeleted: false };

  // Filter by date if provided
  if (date) {
    bookingQuery.date = date;
  }

  // Apply other dynamic filters
  Object.assign(bookingQuery, filters);

  // Fetch bookings
  const bookings = await Booking.find(bookingQuery)
    .sort({ date: -1 })
    .populate({
      path: 'vendor',
      select: 'businessName email phone',
    })
    .populate({
      path: 'service',
      select: 'name images price serviceId',
    })
    .populate({
      path: 'assignedToMember',
      select: 'firstName lastName email phone image speciality',
    });

  return bookings;
};

const getBookingsByEmailFromDB = async (email: string) => {
  if (!email) {
    throw new AppError(400, 'Email is required');
  }

  const bookings = await Booking.find({ email, isDeleted: false })
    .populate({
      path: 'vendor',
      select: 'businessName email phone userId',
      populate: {
        path: 'userId',
        select: '_id fullName email image',
      },
    })
    .populate({
      path: 'service',
      select: 'name images price serviceId',
    })
    .populate({
      path: 'assignedToMember',
      select: 'firstName lastName email phone speciality image',
    })
    .sort({ createdAt: -1 })
    .select('-__v -isDeleted');

  return bookings;
};

const getBookingByIdFromDB = async (id: string) => {
  const result = await Booking.findById(id).populate('service');

  if (!result) {
    throw new AppError(404, 'This Booking not found');
  }

  if (result.isDeleted === true) {
    throw new AppError(400, 'This Booking has been deleted');
  }

  return result;
};

// The side of a booking a logged-in account acts for
const getBookingParty = (actor: JwtPayload): TBookingRequestParty =>
  actor.role === 'user' ? 'user' : 'vendor';

// Only the booking's own customer or its own vendor (and that vendor's team) may act on it
const assertBookingParty = (booking: TBooking, actor: JwtPayload) => {
  const isParty =
    actor.role === 'user'
      ? String(booking.user) === String(actor.userId)
      : String(booking.vendor) === String(actor.vendorId);

  if (!isParty) {
    throw new AppError(403, 'You are not allowed to manage this booking');
  }
};

// A reschedule request counts as pending until the other party answers it.
// Requests saved before `status` existed are pending while vendorApproved is null.
const isRescheduleRequestPending = (request?: IBookingRequest) => {
  if (!request || request.type !== 'reschedule') return false;
  if (request.status) return request.status === 'pending';
  return (
    request.vendorApproved === null || request.vendorApproved === undefined
  );
};

// The proposed slot must be in the future and free for the assigned team member
const assertRescheduleSlotIsValid = async (
  booking: TBooking & { _id: Types.ObjectId },
  newDate: string,
  newTime: string,
) => {
  const [slotStartStr, slotEndStr] = newTime.split(' - ');
  if (!slotStartStr || !slotEndStr) {
    throw new AppError(400, 'Invalid time slot for the reschedule request');
  }

  const vendorData = await Vendor.findById(booking.vendor).lean();
  const slotStatus = getSlotTimeStatus(newDate, newTime, vendorData?.timeZone);

  if (slotStatus === 'past_date') {
    throw new AppError(400, 'Cannot reschedule to a past date');
  }

  if (slotStatus === 'past_time') {
    throw new AppError(
      400,
      'Cannot reschedule to a time slot that has already passed',
    );
  }

  if (booking.assignedToMember) {
    const memberBookings = await Booking.find({
      _id: { $ne: booking._id },
      assignedToMember: booking.assignedToMember,
      date: newDate,
      status: { $ne: 'cancelled' },
      isDeleted: false,
    }).lean();

    if (memberBookings.some((b) => isTimeOverlapping(b.time, newTime))) {
      throw new AppError(
        409,
        'The assigned team member is already booked for this time slot',
      );
    }
  }

  return vendorData;
};

const updateBookingRequestIntoDB = async (
  bookingId: string,
  payload: TBooking,
  actor: JwtPayload,
) => {
  // 1️⃣ Validate booking ID
  if (!Types.ObjectId.isValid(bookingId)) {
    throw new AppError(400, 'Invalid booking ID');
  }

  // 2️⃣ Fetch existing booking
  const booking = await Booking.findById(bookingId);
  if (!booking) {
    throw new AppError(404, 'Booking not found');
  }

  // Only this booking's customer or its vendor (and the vendor's team) may change it
  assertBookingParty(booking, actor);

  // ─── Reschedule request ──────────────────────────────────────
  // Whoever sends it is the initiator; the OTHER party approves or rejects it.
  // The booking keeps its current date and time until then.
  // A bare date/time change is a reschedule too, so it follows the same rule.
  const calendarDay = (value: unknown) => String(value).slice(0, 10);
  const changesSchedule =
    (payload.date !== undefined &&
      calendarDay(payload.date) !== calendarDay(booking.date)) ||
    (payload.time !== undefined && payload.time !== booking.time);

  if (
    payload.request?.type === 'reschedule' ||
    (changesSchedule && payload.request?.type !== 'cancel')
  ) {
    return createRescheduleRequest(booking, payload, actor);
  }

  // 3️⃣ Only the contact details can be edited here. Price, payment, status,
  // ownership and the rest are set by their own flows (payment confirmation,
  // status update, member assignment) and are ignored if sent.
  const editableFields = ['name', 'email', 'phone'] as const;
  for (const key of editableFields) {
    if (payload[key] !== undefined) {
      booking[key] = payload[key];
    }
  }

  // 4️⃣ Handle request if provided
  if (payload.request) {
    const party = getBookingParty(actor);
    const type = payload.request.type ?? 'none';

    if (
      type === 'cancel' &&
      ['cancelled', 'completed'].includes(booking.status)
    ) {
      throw new AppError(400, `Cannot cancel a ${booking.status} booking`);
    }

    // Clearing the request must not wipe a reschedule the other party is waiting on
    if (
      type === 'none' &&
      isRescheduleRequestPending(booking.request) &&
      (booking.request?.requestedBy ?? 'user') !== party
    ) {
      throw new AppError(
        409,
        'There is a pending reschedule request for this booking. Please approve or reject it first.',
      );
    }

    // Only the vendor side can approve a cancellation; a customer cannot approve their own
    const vendorApproved =
      type === 'cancel' && party === 'vendor'
        ? (payload.request.vendorApproved ?? null)
        : null;

    booking.request = {
      type,
      reason: payload.request.reason,
      vendorApproved,
      requestedBy: party,
      updatedAt: new Date(),
    };

    // A cancellation the vendor approves right away takes effect immediately
    if (type === 'cancel' && vendorApproved === true) {
      booking.status = 'cancelled';
    }
  }

  // 5️⃣ Save updated booking
  await booking.save();

  // A plain booking update is not a request — nothing to announce
  if (payload.request?.type !== 'cancel') {
    return booking;
  }

  // 6️⃣ Notification — cancellation request
  const requestLabel = 'Cancellation';

  await NotificationServices.insertNotificationIntoDB({
    receiver: booking?.user,
    message: `📋 ${requestLabel} Request Submitted`,
    description: `Your ${requestLabel.toLowerCase()} request for "${booking.serviceName}" has been submitted. Please wait for vendor approval.`,
    reference: booking?._id,
    model_type: ModeType.Booking,
  });

  await NotificationServices.insertNotificationIntoDB({
    receiver: booking?.vendor,
    message: `⚠️ Booking ${requestLabel} Request`,
    description: `A buyer has requested a ${requestLabel.toLowerCase()} for "${booking.serviceName}". Please review from your dashboard.`,
    reference: booking?._id,
    model_type: ModeType.Booking,
  });

  // 7️⃣ Send email to customer confirming the request was received
  const year = new Date().getFullYear();

  await sendEmail(
    booking.email,
    `📋 ${requestLabel} Request Submitted — ${booking.serviceName}`,
    requestSubmittedTemplate(
      booking,
      requestLabel,
      payload.request?.reason,
      year,
    ),
  );

  return booking;
};

const createRescheduleRequest = async (
  booking: HydratedDocument<TBooking>,
  payload: TBooking,
  actor: JwtPayload,
) => {
  assertBookingParty(booking, actor);

  if (['cancelled', 'completed'].includes(booking.status)) {
    throw new AppError(400, `Cannot reschedule a ${booking.status} booking`);
  }

  const requestedBy = getBookingParty(actor);

  // The other party's request must be answered before a new one is raised
  if (
    isRescheduleRequestPending(booking.request) &&
    (booking.request?.requestedBy ?? 'user') !== requestedBy
  ) {
    throw new AppError(
      409,
      'There is already a pending reschedule request for this booking. Please approve or reject it first.',
    );
  }

  // Accept the proposed slot either inside `request` or as top-level date/time
  const newDate = toCalendarDate(
    payload.request?.newDate ?? payload.date ?? booking.date,
  );
  const newTime = payload.request?.newTime ?? payload.time ?? booking.time;

  if (!newDate || !newTime) {
    throw new AppError(
      400,
      'New date and time are required for a reschedule request',
    );
  }

  if (
    newDate === String(booking.date).slice(0, 10) &&
    newTime === booking.time
  ) {
    throw new AppError(
      400,
      'The new date and time are the same as the current booking',
    );
  }

  const vendorData = await assertRescheduleSlotIsValid(
    booking,
    newDate,
    newTime,
  );

  booking.request = {
    type: 'reschedule',
    reason: payload.request?.reason,
    newDate,
    newTime,
    requestedBy,
    status: 'pending',
    vendorApproved: null,
    updatedAt: new Date(),
  };

  await booking.save();

  const year = new Date().getFullYear();
  const vendorName = vendorData?.businessName || 'The vendor';
  const slotRows: [string, string][] = [
    ['Service', booking.serviceName],
    ['Current Schedule', `${booking.date} at ${booking.time}`],
    ['Requested Schedule', `${newDate} at ${newTime}`],
    ...(payload.request?.reason
      ? ([['Reason', payload.request.reason]] as [string, string][])
      : []),
  ];

  if (requestedBy === 'user') {
    // ─── Customer asked → the vendor decides ───
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.user,
      message: '📋 Reschedule Request Submitted',
      description: `Your request to move "${booking.serviceName}" to ${newDate} at ${newTime} has been submitted. Please wait for the vendor to approve or reject it.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.vendor,
      message: '⚠️ Reschedule Request — Action Required',
      description: `${booking.name} has requested to move "${booking.serviceName}" from ${booking.date} at ${booking.time} to ${newDate} at ${newTime}. Please approve or reject it from your dashboard.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await sendEmail(
      booking.email,
      `📋 Reschedule Request Submitted — ${booking.serviceName}`,
      requestSubmittedTemplate(
        booking,
        'Reschedule',
        payload.request?.reason,
        year,
      ),
    );

    if (vendorData?.email) {
      await sendEmail(
        vendorData.email,
        `⚠️ Reschedule Request — Action Required — ${booking.serviceName}`,
        bookingRequestNoticeTemplate({
          title: 'Reschedule Request',
          subtitle: 'Your approval is required',
          icon: '📅',
          recipientName: vendorData.businessName,
          intro: `<strong>${booking.name}</strong> has requested to reschedule their booking for <strong>${booking.serviceName}</strong>. The booking keeps its current schedule until you respond.`,
          rows: slotRows,
          note: '⚠️ &nbsp;Please approve or reject this request from your dashboard.',
          year,
        }),
      );
    }
  } else {
    // ─── Vendor asked → the customer decides ───
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.user,
      message: '⚠️ Reschedule Request — Action Required',
      description: `${vendorName} has requested to move your booking "${booking.serviceName}" from ${booking.date} at ${booking.time} to ${newDate} at ${newTime}. Please approve or reject this request.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.vendor,
      message: '📋 Reschedule Request Sent',
      description: `Your request to move "${booking.serviceName}" for ${booking.name} to ${newDate} at ${newTime} has been sent. The booking will change only after the customer approves it.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await sendEmail(
      booking.email,
      `⚠️ Reschedule Request — Action Required — ${booking.serviceName}`,
      bookingRequestNoticeTemplate({
        title: 'Reschedule Request',
        subtitle: 'Your approval is required',
        icon: '📅',
        recipientName: booking.name,
        intro: `<strong>${vendorName}</strong> has requested to reschedule your booking for <strong>${booking.serviceName}</strong>. Your booking keeps its current schedule until you respond.`,
        rows: slotRows,
        note: '⚠️ &nbsp;Please approve or reject this request from your dashboard.',
        year,
      }),
    );
  }

  return booking;
};

const bookingApprovedRequestIntoDB = async (
  bookingId: string,
  approved: boolean,
  actor: JwtPayload,
) => {
  // 1️⃣ Find the booking
  const booking = await Booking.findById(bookingId);
  if (!booking) {
    throw new AppError(404, 'booking not found');
  }

  // 2️⃣ Check if request exists
  if (!booking.request || booking.request.type === 'none') {
    throw new AppError(400, 'No request submitted for this booking');
  }

  // ─── Reschedule request → answered by the party that did NOT raise it ───
  if (booking.request.type === 'reschedule') {
    return respondToRescheduleRequest(booking, approved, actor);
  }

  // ─── Cancellation request → answered by the vendor ───
  if (getBookingParty(actor) !== 'vendor') {
    throw new AppError(
      403,
      'Only the vendor can approve or reject this request',
    );
  }

  const vendorApproved = approved;

  // 3️⃣ Update vendorApproved and updatedAt
  booking.request.vendorApproved = Boolean(vendorApproved);

  // 4️⃣ Save the updated booking
  const updatedBooking = await booking.save();

  // 5️⃣ Notify + email user based on approval
  const requestLabel = 'Cancellation';
  const year = new Date().getFullYear();

  if (vendorApproved) {
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.user,
      message: '🎉 Your Request Has Been Approved!',
      description: `Your booking ${booking.serviceName} request (${booking.request.type}) has been approved by the vendor.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await sendEmail(
      booking.email,
      `✅ ${requestLabel} Request Approved — ${booking.serviceName}`,
      requestApprovedTemplate(booking, requestLabel, year),
    );
  } else {
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.user,
      message: '❌ Your Request Was Not Approved',
      description: `Your booking ${booking.serviceName} request (${booking.request.type}) has been declined.`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await sendEmail(
      booking.email,
      `❌ ${requestLabel} Request Declined — ${booking.serviceName}`,
      requestRejectedTemplate(booking, requestLabel, year),
    );
  }

  return updatedBooking;
};

const respondToRescheduleRequest = async (
  booking: HydratedDocument<TBooking>,
  approved: boolean,
  actor: JwtPayload,
) => {
  const request = booking.request as IBookingRequest;

  assertBookingParty(booking, actor);

  if (!isRescheduleRequestPending(request)) {
    throw new AppError(
      400,
      'This reschedule request has already been answered',
    );
  }

  // Requests saved before `requestedBy` existed were always raised by the customer
  const requestedBy = request.requestedBy ?? 'user';
  const responder = getBookingParty(actor);

  if (responder === requestedBy) {
    throw new AppError(
      403,
      requestedBy === 'vendor'
        ? 'This reschedule was requested by the vendor. Only the customer can approve or reject it.'
        : 'This reschedule was requested by the customer. Only the vendor can approve or reject it.',
    );
  }

  if (['cancelled', 'completed'].includes(booking.status)) {
    throw new AppError(400, `Cannot reschedule a ${booking.status} booking`);
  }

  const previousDate = booking.date;
  const previousTime = booking.time;
  const { newDate, newTime } = request;

  let vendorData = null;

  if (approved && newDate && newTime) {
    // The slot may have been taken, or passed, while the request was waiting
    vendorData = await assertRescheduleSlotIsValid(booking, newDate, newTime);
    booking.date = newDate;
    booking.time = newTime;
  } else {
    vendorData = await Vendor.findById(booking.vendor).lean();
  }

  request.status = approved ? 'approved' : 'rejected';
  request.respondedAt = new Date();
  request.updatedAt = new Date();
  // Kept for screens that still read vendorApproved
  if (responder === 'vendor') {
    request.vendorApproved = approved;
  }

  const updatedBooking = await booking.save();

  const year = new Date().getFullYear();
  const vendorName = vendorData?.businessName || 'The vendor';
  const decision = approved ? 'approved' : 'declined';
  const outcome = approved
    ? newDate && newTime
      ? `The booking is now scheduled for ${newDate} at ${newTime}.`
      : 'The booking has been rescheduled.'
    : `The booking stays on ${previousDate} at ${previousTime}.`;

  if (requestedBy === 'user') {
    // ─── Vendor answered the customer's request ───
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.user,
      message: approved
        ? '🎉 Reschedule Request Approved'
        : '❌ Reschedule Request Declined',
      description: `${vendorName} has ${decision} your reschedule request for "${booking.serviceName}". ${outcome}`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    await sendEmail(
      booking.email,
      approved
        ? `✅ Reschedule Request Approved — ${booking.serviceName}`
        : `❌ Reschedule Request Declined — ${booking.serviceName}`,
      approved
        ? requestApprovedTemplate(booking, 'Reschedule', year)
        : requestRejectedTemplate(booking, 'Reschedule', year),
    );
  } else {
    // ─── Customer answered the vendor's request ───
    await NotificationServices.insertNotificationIntoDB({
      receiver: booking.vendor,
      message: approved
        ? '🎉 Reschedule Request Approved'
        : '❌ Reschedule Request Declined',
      description: `${booking.name} has ${decision} your reschedule request for "${booking.serviceName}". ${outcome}`,
      reference: booking._id,
      model_type: ModeType.Booking,
    });

    if (vendorData?.email) {
      await sendEmail(
        vendorData.email,
        approved
          ? `✅ Reschedule Request Approved — ${booking.serviceName}`
          : `❌ Reschedule Request Declined — ${booking.serviceName}`,
        bookingRequestNoticeTemplate({
          title: approved
            ? 'Reschedule Request Approved'
            : 'Reschedule Request Declined',
          subtitle: approved
            ? 'The customer accepted the new schedule'
            : 'The customer kept the original schedule',
          icon: approved ? '✅' : '❌',
          recipientName: vendorData.businessName,
          intro: `<strong>${booking.name}</strong> has <strong>${decision}</strong> your reschedule request for <strong>${booking.serviceName}</strong>. ${outcome}`,
          rows: [
            ['Service', booking.serviceName],
            ['Customer', booking.name],
            ['Schedule', `${booking.date} at ${booking.time}`],
          ],
          note: '💡 &nbsp;You can review this booking from your dashboard.',
          year,
        }),
      );
    }
  }

  return updatedBooking;
};

const bookingAssignedToMemberIntoDB = async (
  id: string,
  payload: { assignedToMember: string },
) => {
  // 1️⃣ Booking exists check
  const isBookingExists = await Booking.findById(id);

  if (!isBookingExists) {
    throw new AppError(404, 'This booking is not found');
  }

  // 2️⃣ Booking status check — cannot assign if cancelled or completed
  if (['cancelled', 'completed'].includes(isBookingExists.status)) {
    throw new AppError(
      400,
      `Cannot assign a team member to a ${isBookingExists.status} booking`,
    );
  }

  const assignedMemberId = payload.assignedToMember;

  // 3️⃣ Validate team member (ownership + active + overlap-aware conflict)
  const teamMemberExists = await validateTeamMemberForBooking(
    isBookingExists.vendor,
    assignedMemberId,
    isBookingExists.date,
    isBookingExists.time,
    id,
  );

  // 4️⃣ Update booking
  const result = await Booking.findByIdAndUpdate(
    id,
    { assignedToMember: assignedMemberId },
    { new: true, runValidators: true },
  );

  // 5️⃣ Race condition guard
  if (!result) {
    throw new AppError(404, 'Booking update failed');
  }

  // 6️⃣ Notification to customer
  await NotificationServices.insertNotificationIntoDB({
    receiver: isBookingExists.user,
    message: '📋 Your specialist has been assigned!',
    description: `${teamMemberExists.firstName} ${teamMemberExists.lastName} has been assigned to your booking for "${isBookingExists.serviceName}" on ${isBookingExists.date} at ${isBookingExists.time}.`,
    reference: isBookingExists._id,
    model_type: ModeType.Booking,
  });

  await NotificationServices.insertNotificationIntoDB({
    receiver: teamMemberExists.user,
    message: '📅 A New Appointment Has Been Assigned to You',
    description: `You have been assigned to "${isBookingExists.serviceName}" on ${isBookingExists.date} at ${isBookingExists.time} by the vendor.`,
    reference: isBookingExists._id,
    model_type: ModeType.Booking,
  });

  // 7️⃣ Email to team member
  const memberName = `${teamMemberExists.firstName} ${teamMemberExists.lastName}`;
  const bookingDate = new Date(isBookingExists.date).toLocaleDateString(
    'en-US',
    { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
  );
  const year = new Date().getFullYear();

  await sendEmail(
    teamMemberExists.email,
    `📋 New Booking Assigned — ${isBookingExists.serviceName}`,
    memberAssignedTemplate(
      memberName,
      {
        serviceName: isBookingExists.serviceName,
        date: isBookingExists.date,
        time: isBookingExists.time,
        status: isBookingExists.status,
        name: isBookingExists.name,
        email: isBookingExists.email,
        phone: isBookingExists.phone,
      },
      bookingDate,
      year,
    ),
  );

  return result;
};

const updateBookingStatusIntoDB = async (
  id: string,
  payload: { status: string },
) => {
  const isBookingExists = await Booking.findById(id);

  if (!isBookingExists) {
    throw new AppError(404, 'This booking is not found');
  }

  const result = await Booking.findByIdAndUpdate(id, payload, { new: true });

  await NotificationServices.insertNotificationIntoDB({
    receiver: isBookingExists.user,
    message: `Booking Status Updated`,
    description: `Your booking for ${isBookingExists.serviceName} is now marked as ${payload.status}.`,
    reference: result?._id,
    model_type: ModeType.Booking,
  });

  // Send email only for completed or cancelled status
  const year = new Date().getFullYear();

  if (payload.status === 'completed') {
    await sendEmail(
      isBookingExists.email,
      `🎉 Service Completed — ${isBookingExists.serviceName}`,
      serviceCompletedTemplate(isBookingExists, year),
    );
  } else if (payload.status === 'cancelled') {
    await sendEmail(
      isBookingExists.email,
      `🚫 Booking Cancelled — ${isBookingExists.serviceName}`,
      bookingCancelledTemplate(isBookingExists, year),
    );
  }

  return result;
};

const getAvailableTeamMembersFromDB = async (
  vendorId: string,
  date: string,
  time: string,
) => {
  const allMembers = await TeamMember.find({
    vendor: vendorId,
    // role: 'team_member',
    isActive: true,
    isDeleted: false,
  }).lean();

  if (!allMembers.length) return [];

  const allBookingsOnDate = await Booking.find({
    vendor: vendorId,
    date,
    status: { $ne: 'cancelled' },
    assignedToMember: { $ne: null },
  })
    .select('assignedToMember time')
    .lean();

  const busyIds = new Set(
    allBookingsOnDate
      .filter((b) => isTimeOverlapping(b.time, time))
      .map((b) => b.assignedToMember?.toString()),
  );

  return allMembers.map((m) => ({
    ...m,
    isBooked: busyIds.has(m._id.toString()),
  }));
};

export const BookingServices = {
  createBookingIntoDB,
  getBookingsByEmailFromDB,
  getBookingByIdFromDB,
  updateBookingRequestIntoDB,
  getAllBookingByVendorFromDB,
  getBookingAppointmentsFromDB,
  getBookingsByAssignedMember,
  bookingApprovedRequestIntoDB,
  bookingAssignedToMemberIntoDB,
  updateBookingStatusIntoDB,
  getAvailableTeamMembersFromDB,
};
