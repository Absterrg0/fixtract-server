import mongoose, { Schema, Document, Types } from 'mongoose';

/** One visitor who opened a project page, at most once per day. */
export interface IProjectView extends Document {
  project: Types.ObjectId;
  professional: Types.ObjectId;
  viewer?: Types.ObjectId;
  visitorKey: string;
  dayKey: string;
  city?: string | null;
  country?: string | null;
  createdAt: Date;
}

const projectViewSchema = new Schema<IProjectView>(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    professional: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    viewer: { type: Schema.Types.ObjectId, ref: 'User' },
    visitorKey: { type: String, required: true },
    dayKey: { type: String, required: true },
    city: { type: String, default: null, trim: true },
    country: { type: String, default: null, trim: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

projectViewSchema.index({ project: 1, visitorKey: 1, dayKey: 1 }, { unique: true });
projectViewSchema.index({ professional: 1, createdAt: -1 });
projectViewSchema.index({ viewer: 1 });
projectViewSchema.index({ createdAt: 1 });

export default (mongoose.models.ProjectView as mongoose.Model<IProjectView>) ||
  mongoose.model<IProjectView>('ProjectView', projectViewSchema);
