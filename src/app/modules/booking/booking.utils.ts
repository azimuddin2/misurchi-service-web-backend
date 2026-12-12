import { Types } from 'mongoose';
import { DateTime } from 'luxon';
import AppError from '../../errors/AppError';
import { TeamMember } from '../teamMember/teamMember.model';
import { Booking } from './booking.model';

export const generateBookingId = (): string => {
  const randomNumber = Math.floor(1000 + Math.random() * 9000);
  return `#BKG-${randomNumber}`;
};

// "11:00 AM", "11:00 am", "11:00 a.m." and 24-hour "13:00" are all accepted
export const parseTimeToMinutes = (str: string) => {
  const [time, rawModifier = ''] = str.trim().split(/\s+/);
  const modifier = rawModifier.replace(/\./g, '').toUpperCase();
  const [h, m] = time.split(':').map(Number);
  let hours = h + (modifier === 'PM' && h !== 12 ? 12 : 0);
  if (modifier === 'AM' && h === 12) hours = 0;
  return hours * 60 + (m || 0);
};

// A booking date is a calendar day ("2026-11-09"), not a moment in time.
// Clients sometimes send a full timestamp ("2026-11-09T05:00:00.000Z");
// only its calendar part is the day the customer picked. Converting that
// timestamp into the vendor's timezone would shift it to the previous day
// for vendors west of the customer, which is how a same-day booking ended
// up rejected as "a past date".
export const toCalendarDate = (value: unknown) => {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? '').trim());

  if (!match || !DateTime.fromISO(match[1]).isValid) {
    throw new AppError(400, 'Invalid date. Use the format YYYY-MM-DD.');
  }

  return match[1];
};

// The vendor's timezone as something luxon understands. Stored values vary
// ("UTC-5", "GMT+6", "(UTC-05:00) Eastern Time", "America/New_York"); an
// unreadable one must never make every date look like the past, so it
// falls back to UTC.
export const resolveTimeZone = (timeZone?: string | null) => {
  const raw = String(timeZone ?? '').trim();
  const normalized = raw.replace(/[−–—]/g, '-').replace(/^GMT/i, 'UTC');
  const candidates = [raw, normalized];

  const offset = /(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?/i.exec(
    normalized,
  );
  if (offset) {
    const minutes = offset[3] && offset[3] !== '00' ? `:${offset[3]}` : '';
    candidates.push(`UTC${offset[1]}${Number(offset[2])}${minutes}`);
  }

  return (
    candidates.find((zone) => zone && DateTime.now().setZone(zone).isValid) ||
    'UTC'
  );
};

// The vendor's timezone in a form browsers also understand, for the UI to
// work out "today" and past slots on the vendor's clock, as the API does.
// Stored values are mostly fixed offsets ("UTC+6"), which Intl rejects, so
// whole-hour offsets become IANA "Etc/GMT" zones (sign inverted by IANA:
// UTC+6 is "Etc/GMT-6"). utcOffsetMinutes is the current offset either way.
export const getVendorTimeZoneInfo = (
  timeZone?: string | null,
  now: DateTime = DateTime.now(),
) => {
  const resolved = resolveTimeZone(timeZone);
  const vendorNow = now.setZone(resolved);
  const offset = vendorNow.offset;

  let ianaTimeZone = vendorNow.zone.type === 'iana' ? resolved : undefined;
  if (!ianaTimeZone && offset % 60 === 0 && Math.abs(offset) <= 14 * 60) {
    const hours = -offset / 60;
    ianaTimeZone =
      hours === 0 ? 'Etc/UTC' : `Etc/GMT${hours > 0 ? '+' : ''}${hours}`;
  }

  return {
    timeZone: ianaTimeZone ?? resolved,
    utcOffsetMinutes: offset,
    stored: timeZone ?? null,
  };
};

// Is this slot still ahead of "now" on the vendor's own clock?
export const getSlotTimeStatus = (
  calendarDate: string,
  time: string,
  timeZone?: string | null,
  now: DateTime = DateTime.now(),
): 'past_date' | 'past_time' | 'upcoming' => {
  const vendorNow = now.setZone(resolveTimeZone(timeZone));
  const todayStr = vendorNow.toFormat('yyyy-MM-dd');

  if (calendarDate < todayStr) return 'past_date';

  if (calendarDate === todayStr) {
    const slotStart = parseTimeToMinutes(time.split(' - ')[0]);
    if (slotStart <= vendorNow.hour * 60 + vendorNow.minute) return 'past_time';
  }

  return 'upcoming';
};

// Weekday of a calendar date ("monday" … "sunday"); the same everywhere
export const getWeekDay = (calendarDate: string) =>
  DateTime.fromISO(calendarDate, { zone: 'UTC' })
    .setLocale('en')
    .toFormat('cccc')
    .toLowerCase();

export const isTimeOverlapping = (timeA: string, timeB: string) => {
  const [aStartStr, aEndStr] = timeA.split(' - ');
  const [bStartStr, bEndStr] = timeB.split(' - ');

  const aStart = parseTimeToMinutes(aStartStr);
  const aEnd = parseTimeToMinutes(aEndStr);
  const bStart = parseTimeToMinutes(bStartStr);
  const bEnd = parseTimeToMinutes(bEndStr);

  return aStart < bEnd && aEnd > bStart;
};

export const validateTeamMemberForBooking = async (
  vendorId: Types.ObjectId | string,
  memberId: string,
  date: string,
  time: string,
  excludeBookingId?: string,
) => {
  if (!Types.ObjectId.isValid(memberId)) {
    throw new AppError(400, 'Invalid Team Member ID');
  }

  const teamMember = await TeamMember.findById(memberId).lean();
  if (!teamMember) {
    throw new AppError(404, 'Team member not found');
  }

  if (teamMember.isDeleted) {
    throw new AppError(400, 'This team member has been removed');
  }

  if (!teamMember.isActive) {
    throw new AppError(400, 'This team member is currently inactive');
  }

  // vendor field could be ObjectId or populated TVendor — handle both
  const memberVendorId =
    typeof teamMember.vendor === 'object' && '_id' in teamMember.vendor
      ? (teamMember.vendor as any)._id.toString()
      : teamMember.vendor.toString();

  if (memberVendorId !== vendorId.toString()) {
    throw new AppError(400, 'This team member does not belong to this vendor');
  }

  const conflictQuery: Record<string, unknown> = {
    assignedToMember: memberId,
    date,
    time,
    status: { $ne: 'cancelled' },
  };
  if (excludeBookingId) conflictQuery._id = { $ne: excludeBookingId };

  const conflict = await Booking.findOne(conflictQuery).lean();
  if (conflict) {
    throw new AppError(
      409,
      'This team member is already booked for this time slot',
    );
  }

  return teamMember;
};

export const getAvailableTeamMembersForSlot = async (
  vendorId: string,
  date: string,
  time: string,
) => {
  const allMembers = await TeamMember.find({
    vendor: vendorId,
    role: 'team_member',
    isActive: true,
    isDeleted: false,
  }).lean();

  if (!allMembers.length) return [];

  const busyBookings = await Booking.find({
    vendor: vendorId,
    date,
    time,
    status: { $ne: 'cancelled' },
    assignedToMember: { $ne: null },
  })
    .select('assignedToMember')
    .lean();

  const busyIds = new Set(
    busyBookings.map((b) => b.assignedToMember?.toString()),
  );

  return allMembers.filter((m) => !busyIds.has(m._id.toString()));
};
