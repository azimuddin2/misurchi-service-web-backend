import { Types } from 'mongoose';

export type TReferralSettings = {
  _id?: Types.ObjectId;
  pointsPerReferral: number;
  pointValue: number;
  minPayoutAmount?: number;
  createdAt?: string;
  updatedAt?: string;
};
