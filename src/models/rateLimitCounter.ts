import mongoose, { Schema } from 'mongoose';

/** One attempt counter per limiter key; MongoDB removes it after its window. */
export interface IRateLimitCounter {
  _id: string;
  hits: number;
  expiresAt: Date;
}

const RateLimitCounterSchema = new Schema<IRateLimitCounter>(
  {
    _id: { type: String, required: true },
    hits: { type: Number, required: true },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);
RateLimitCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IRateLimitCounter>('RateLimitCounter', RateLimitCounterSchema);
