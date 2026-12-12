import {
  TBookingStatus,
  TPaymentStatus,
  TPaymentType,
} from './booking.interface';

export const BookingStatus: TBookingStatus[] = [
  'pending',
  'ongoing',
  'confirmed',
  'cancelled',
  'completed',
];

export const PaymentType: TPaymentType[] = ['half', 'full', 'later'];

// 'half-paid' is set when the first 50% of a half-payment booking is paid.
// Leaving it out made every booking.save() on such a booking fail validation,
// which is why half-paid bookings could not be rescheduled.
export const PaymentStatus: TPaymentStatus[] = [
  'pending',
  'paid',
  'half-paid',
  'refunded',
  'failed',
];

export const bookingSearchableFields = [
  'name',
  'email',
  'phone',
  'status',
  'serviceName',
];
