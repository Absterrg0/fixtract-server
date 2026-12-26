import { Request, Response } from 'express';
import ServiceView from '../../models/serviceView';
import CmsContent from '../../models/cmsContent';
import { pageVisitorOf, visitorPlace } from '../../utils/pageVisitor';
import { param } from '../../utils/requestParams';
import {
  filterCmsDocsWithPublishedSource,
  type CmsVisibilityDoc,
} from '../../utils/cms/publicVisibility';

const SERVICE_ID_PATTERN = /^[a-z0-9][a-z0-9\-_]{0,80}$/i;

export const recordServiceView = async (req: Request, res: Response) => {
  try {
    const rawServiceId = param(req.params.serviceId).trim();
    if (!rawServiceId || !SERVICE_ID_PATTERN.test(rawServiceId)) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_SERVICE_ID', message: 'Invalid service id' } });
    }
    const serviceId = rawServiceId.toLowerCase();

    const knownLandings = (await CmsContent.find({
      type: 'landing',
      slug: serviceId,
      status: 'published',
    })
      .select('type status activeCountries translatedFrom')
      .lean()) as CmsVisibilityDoc[];

    // Landings are country-agnostic, so only publication matters here: a
    // translation whose source is draft/missing must not record a view for a
    // page the public detail endpoint would not serve. Any visible locale for
    // the slug is enough (public reads fall back to English).
    const visibleLandings = await filterCmsDocsWithPublishedSource(knownLandings);
    if (visibleLandings.length === 0) {
      return res.json({ success: true, data: { recorded: false, reason: 'unknown_service' } });
    }

    const { viewerId, visitorKey, dayKey } = pageVisitorOf(req);
    const { city, country } = await visitorPlace(viewerId);

    try {
      await ServiceView.create({
        serviceId,
        viewer: viewerId,
        visitorKey,
        dayKey,
        city,
        country,
      });
      return res.json({ success: true, data: { recorded: true } });
    } catch (err: any) {
      if (err?.code === 11000) {
        return res.json({ success: true, data: { recorded: false, reason: 'duplicate' } });
      }
      throw err;
    }
  } catch (error: any) {
    console.error('Error recording service view:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to record view' } });
  }
};
