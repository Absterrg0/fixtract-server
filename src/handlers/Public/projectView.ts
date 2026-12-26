import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Project from '../../models/project';
import ProjectView from '../../models/projectView';
import { params } from '../../utils/requestParams';
import { UserFacingError } from '../../utils/appErrors';
import { pageVisitorOf, visitorPlace } from '../../utils/pageVisitor';
import { withAnonymizationWriteFence } from '../../utils/support/accountGuard';

/** Counts one view of a published project page per visitor and day. */
export const recordProjectView = async (req: Request, res: Response) => {
  const notFound = () =>
    res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Project not found' } });
  try {
    const { id } = params(req.params);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Invalid project ID' } });
    }
    const project = await Project.findOne({ _id: id, status: 'published' })
      .select('_id professionalId')
      .lean();
    if (!project?.professionalId) return notFound();

    const professional = new mongoose.Types.ObjectId(String(project.professionalId));
    const { viewerId, visitorKey, dayKey } = pageVisitorOf(req);
    if (viewerId && viewerId.equals(professional)) {
      return res.json({ success: true, data: { recorded: false, reason: 'self_view' } });
    }

    const place = await visitorPlace(viewerId);
    try {
      await withAnonymizationWriteFence([professional, viewerId], async (session) =>
        ProjectView.create(
          [{ project: project._id, professional, viewer: viewerId, visitorKey, dayKey, ...place }],
          { session }
        )
      );
      return res.json({ success: true, data: { recorded: true } });
    } catch (err: any) {
      if (err instanceof UserFacingError) return notFound();
      if (err?.code === 11000) {
        return res.json({ success: true, data: { recorded: false, reason: 'duplicate' } });
      }
      throw err;
    }
  } catch (error: any) {
    console.error('Error recording project view:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to record view' } });
  }
};
