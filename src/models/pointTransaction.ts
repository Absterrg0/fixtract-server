import mongoose, { Document, Schema } from 'mongoose';

export type PointTransactionType = 'earn' | 'spend';
export type PointSource = 'referral' | 'booking_completion' | 'redemption' | 'boost' | 'admin-adjustment' | 'expiry' | 'backlink';

export interface IPointTransaction extends Document {
  userId: mongoose.Types.ObjectId;
  type: PointTransactionType;
  source: PointSource;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  description: string;
  relatedBooking?: mongoose.Types.ObjectId;
  relatedReferral?: mongoose.Types.ObjectId;
  expiresAt?: Date;
  metadata?: Record<string, any>;
  /** One-time effect key (e.g. a checkout's points reservation or its release). */
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const pointTransactionSchema = new Schema<IPointTransaction>({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  type: {
    type: String,
    enum: ['earn', 'spend'],
    required: true
  },
  source: {
    type: String,
    enum: ['referral', 'booking_completion', 'redemption', 'boost', 'admin-adjustment', 'expiry', 'backlink'],
    required: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  balanceBefore: {
    type: Number,
    required: true,
    min: 0
  },
  balanceAfter: {
    type: Number,
    required: true,
    min: 0
  },
  description: {
    type: String,
    required: true,
    maxlength: 500
  },
  relatedBooking: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Booking',
    required: false
  },
  relatedReferral: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Referral',
    required: false
  },
  expiresAt: {
    type: Date,
    required: false
  },
  metadata: {
    type: Schema.Types.Mixed,
    required: false
  },
  idempotencyKey: {
    type: String,
    required: false
  }
}, {
  timestamps: true
});

pointTransactionSchema.index({ userId: 1, createdAt: -1 });
pointTransactionSchema.index({ userId: 1, type: 1 });
pointTransactionSchema.index({ expiresAt: 1 }, { sparse: true });
pointTransactionSchema.index({ source: 1 });
// FT3 #12 round 3b: the former unique { userId, relatedBooking, source }
// index (sparse does not skip compound keys) allowed ONE redemption per
// booking and one admin adjustment / boost / expiry per user: a milestone's
// second redemption failed with a duplicate key and was silently skipped.
// Booking-completion rewards stay once per booking; every other effect is
// made idempotent by its own key.
pointTransactionSchema.index(
  { userId: 1, relatedBooking: 1, source: 1 },
  {
    name: 'booking_completion_once_per_booking',
    unique: true,
    partialFilterExpression: { source: 'booking_completion', relatedBooking: { $exists: true } },
  },
);
pointTransactionSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
pointTransactionSchema.index({ relatedBooking: 1, source: 1 });

const PointTransaction = mongoose.model<IPointTransaction>('PointTransaction', pointTransactionSchema);

export default PointTransaction;
