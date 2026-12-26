import { Request, Response } from 'express';
import mongoose from 'mongoose';
import ProfileView from '../../models/profileView';
import User from '../../models/user';
import { params } from '../../utils/requestParams';
import { withAnonymizationWriteFence } from '../../utils/support/accountGuard';
import { UserFacingError } from '../../utils/appErrors';
import { pageVisitorOf } from '../../utils/pageVisitor';

export const recordProfessionalView = async (req: Request, res: Response) => {
  try {
    const { id } = params(req.params);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_ID', message: 'Invalid professional id' } });
    }

    const professionalId = new mongoose.Types.ObjectId(id);
    const pro = await User.findOne({
      _id: professionalId,
      role: 'professional',
      deletedAt: null,
      isAnonymized: { $ne: true },
    }).select('_id');
    if (!pro) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Professional not found' } });
    }

    const { viewerId, visitorKey, dayKey } = pageVisitorOf(req);

    if (viewerId && viewerId.equals(professionalId)) {
      return res.json({ success: true, data: { recorded: false, reason: 'self_view' } });
    }

    try {
      await withAnonymizationWriteFence([professionalId, viewerId], async (session) => {
        return ProfileView.create([{
          professional: professionalId,
          viewer: viewerId,
          visitorKey,
          dayKey,
        }], { session });
      });
      return res.json({ success: true, data: { recorded: true } });
    } catch (err: any) {
      if (err instanceof UserFacingError) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Professional not found' } });
      }
      if (err?.code === 11000) {
        return res.json({ success: true, data: { recorded: false, reason: 'duplicate' } });
      }
      throw err;
    }
  } catch (error: any) {
    console.error('Error recording profile view:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to record view' } });
  }
};
