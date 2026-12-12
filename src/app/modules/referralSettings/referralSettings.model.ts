import { model, Schema } from 'mongoose';
import { TReferralSettings } from './referralSettings.interface';
import { DEFAULT_MIN_PAYOUT_AMOUNT } from './referralSettings.constant';

const ReferralSettingsSchema = new Schema<TReferralSettings>(
  {
    pointsPerReferral: {
      type: Number,
      required: [true, 'Referral points are required'],
      min: [1, 'Points must be at least 1'],
    },
    pointValue: {
      type: Number,
      required: [true, 'Point value is required'],
      min: [0, 'Point value cannot be negative'],
    },
    // Earnings (in currency) needed before a vendor can request a payout
    minPayoutAmount: {
      type: Number,
      default: DEFAULT_MIN_PAYOUT_AMOUNT,
      min: [0, 'Minimum payout amount cannot be negative'],
    },
  },
  { timestamps: true },
);

export const ReferralSettings = model<TReferralSettings>(
  'ReferralSettings',
  ReferralSettingsSchema,
);
