import { Types } from 'mongoose';
import { TTeamMember } from '../teamMember/teamMember.interface';

export type TBookingStatus =
  'pending' | 'confirmed' | 'cancelled' | 'ongoing' | 'completed';

export type TPaymentType = 'half' | 'full' | 'later';

export type TPaymentStatus =
  'pending' | 'paid' | 'half-paid' | 'refunded' | 'failed';

export type TBookingRequestType = 'none' | 'cancel' | 'reschedule';

// Which side of the booking raised the request
export type TBookingRequestParty = 'user' | 'vendor';

export type TBookingRequestStatus = 'pending' | 'approved' | 'rejected';

export interface IBookingRequest {
  type?: TBookingRequestType;
  reason?: string;
  newDate?: string;
  newTime?: string;
  vendorApproved?: boolean | null;
  // Reschedule requests: who asked, and the other party's answer
  requestedBy?: TBookingRequestParty;
  status?: TBookingRequestStatus;
  respondedAt?: Date;
  updatedAt?: Date;
}

export type TBooking = {
  bookingId: string;
  vendor: Types.ObjectId;
  user: Types.ObjectId;
  serviceId: string;
  service: Types.ObjectId;
  serviceItemId: string;
  name: string;
  email: string;
  phone: string;
  serviceName: string;
  date: string;
  time: string;
  duration: string;
  price: number;
  status: TBookingStatus;
  paymentType: TPaymentType;
  paymentStatus: TPaymentStatus;
  isDeleted: boolean;

  isPaid: boolean;
  paidAmount?: number;
  remainingAmount?: number;
  trnId?: string;
  trnIds?: string[];

  assignedToMember: Types.ObjectId | TTeamMember | null;

  // Request field for cancel/reschedule
  request?: IBookingRequest;
  isReviewed: boolean;

  createdAt?: string;
  updatedAt?: string;
};

export type TBookingAssigned = {
  serviceName: string;
  date: string;
  time: string;
  status: string;
  name: string;
  email: string;
  phone: string;
};
