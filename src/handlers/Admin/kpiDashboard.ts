import { Request, Response } from 'express';
import Booking from '../../models/booking';
import User from '../../models/user';
import Favorite from '../../models/favorite';
import ServiceView from '../../models/serviceView';
import ServiceConfiguration from '../../models/serviceConfiguration';
import CmsContent from '../../models/cmsContent';
import { buildCsv } from '../../utils/csv';
import { toSlug } from '../../utils/slug';
import { generateKpiPdf } from '../../utils/kpiReport';
import { sendKpiReportEmail } from '../../utils/emailService';
import { uploadBufferToS3 } from '../../utils/s3Upload';
import {
  clampKpiFrom,
  resolveDashboardBaseline,
  toBaselineInfo,
  type DashboardBaselineInfo,
} from '../../utils/adminDashboardBaselines';
import { QUOTATION_SENT_EXPR } from '../../utils/bookingOrigin';
import {
  bookingMetricsAccumulators,
  bookingMetricsProjection,
  buildBookingCountryMatch,
  buildExactCountryRegex,
  computeKpiByRegion,
  computeKpiSummary,
  deriveBookingMetrics,
  loadCohortFacts,
  REPORTING_CURRENCY,
} from '../../utils/kpiMetrics';
import { loadProjectBookingRates } from '../../utils/projectBookingRate';

interface DateRange { from: Date; to: Date; }

const startOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

const parseRange = (req: Request): DateRange => {
  const now = new Date();
  const fromRaw = req.query.from ? String(req.query.from) : '';
  const toRaw = req.query.to ? String(req.query.to) : '';
  const fromParsed = fromRaw ? new Date(fromRaw) : null;
  // The date picker sends a day without a time: the range includes that whole day.
  const toParsed = toRaw ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? `${toRaw}T23:59:59.999Z` : toRaw) : null;
  const from = fromParsed && !isNaN(fromParsed.getTime()) ? fromParsed : startOfMonth(now);
  const to = toParsed && !isNaN(toParsed.getTime()) ? toParsed : now;
  if (from.getTime() > to.getTime()) {
    return { from: to, to: from };
  }
  return { from, to };
};

/**
 * Requested range clamped to the bookingKpis counting-since baseline. KPIs are
 * range aggregates, so a reset simply moves the start of the range forward.
 * `?history=all` turns the clamp off for the request.
 */
const parseKpiRange = async (req: Request): Promise<{ from: Date; to: Date; baseline: DashboardBaselineInfo }> => {
  const range = parseRange(req);
  const resolved = await resolveDashboardBaseline(req, 'bookingKpis');
  const from = resolved.applied && resolved.resetAtDate ? clampKpiFrom(range.from, resolved.resetAtDate) : range.from;
  // A range that ends before the baseline collapses to an empty range at the
  // baseline instead of inverting (from > to) in responses, PDFs and emails.
  const to = from.getTime() > range.to.getTime() ? from : range.to;
  return { from, to, baseline: toBaselineInfo(resolved) };
};

const parseCountry = (req: Request): string | null => {
  const raw = req.query.country ? String(req.query.country).trim() : '';
  if (!raw || raw.toLowerCase() === 'all') return null;
  return raw;
};

// ---------- countries list ----------

export const getKpiCountries = async (_req: Request, res: Response) => {
  try {
    const [bookingCountries, userLocationCountries, userCompanyAddressCountries, userBusinessInfoCountries] = await Promise.all([
      Booking.distinct('location.country'),
      User.distinct('location.country'),
      User.distinct('companyAddress.country'),
      User.distinct('businessInfo.country'),
    ]);
    const set = new Set<string>();
    for (const c of [...bookingCountries, ...userLocationCountries, ...userCompanyAddressCountries, ...userBusinessInfoCountries]) {
      if (c && typeof c === 'string' && c.trim()) set.add(c.trim());
    }
    return res.json({ success: true, data: { countries: Array.from(set).sort((a, b) => a.localeCompare(b)) } });
  } catch (error) {
    console.error('KPI countries error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to load countries' } });
  }
};

// ---------- summary ----------

export const getKpiSummary = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const summary = await computeKpiSummary({ from, to, country });
    return res.json({
      success: true,
      data: {
        range: { from: from.toISOString(), to: to.toISOString() },
        baseline,
        reportingCurrency: REPORTING_CURRENCY,
        country: country || 'all',
        ...summary,
      },
    });
  } catch (error) {
    console.error('KPI summary error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI summary' } });
  }
};

// ---------- by region ----------

export const getKpiByRegion = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const rows = await computeKpiByRegion({ from, to, country: parseCountry(req) });
    return res.json({ success: true, data: { range: { from, to }, baseline, reportingCurrency: REPORTING_CURRENCY, rows } });
  } catch (error) {
    console.error('KPI by-region error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI by region' } });
  }
};

// ---------- by service ----------

export const getKpiByService = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const bookingCountryMatch = buildBookingCountryMatch(country);

    const viewRows = await ServiceView.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, ...(country ? { country: buildExactCountryRegex(country) } : {}) } },
      { $group: { _id: '$serviceId', views: { $sum: 1 } } },
    ]);

    const bookingRows = await Booking.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, ...bookingCountryMatch } },
      { $lookup: { from: 'projects', localField: 'project', foreignField: '_id', as: 'proj' } },
      { $unwind: { path: '$proj', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          serviceRaw: { $trim: { input: { $ifNull: ['$proj.service', { $ifNull: ['$rfqData.serviceType', ''] }] } } },
          ...bookingMetricsProjection,
        },
      },
      {
        $group: {
          _id: { $cond: [{ $eq: ['$serviceRaw', ''] }, '__unknown__', { $toLower: '$serviceRaw' }] },
          serviceLabel: { $first: '$serviceRaw' },
          ...bookingMetricsAccumulators,
        },
      },
    ]);

    const facts = await loadCohortFacts(bookingRows);
    const projectRates = await loadProjectBookingRates({
      from,
      to,
      bookingMatch: bookingCountryMatch,
      viewMatch: country ? { country: buildExactCountryRegex(country) } : {},
      group: {
        stages: [{ $lookup: { from: 'projects', localField: '_id.project', foreignField: '_id', as: 'proj' } }],
        key: {
          $let: {
            vars: { service: { $toLower: { $trim: { input: { $ifNull: [{ $first: '$proj.service' }, ''] } } } } },
            in: { $cond: [{ $eq: ['$$service', ''] }, '__unknown__', '$$service'] },
          },
        },
      },
    });

    const favoriteRows = await Favorite.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, targetType: 'project' } },
      { $lookup: { from: 'projects', localField: 'targetId', foreignField: '_id', as: 'proj' } },
      { $unwind: { path: '$proj', preserveNullAndEmptyArrays: false } },
      ...(country
        ? [
            { $lookup: { from: 'users', localField: 'proj.professionalId', foreignField: '_id', as: 'pro' } },
            { $unwind: { path: '$pro', preserveNullAndEmptyArrays: false } },
            {
              $match: {
                $or: [
                  { 'pro.location.country': buildExactCountryRegex(country) },
                  { 'pro.companyAddress.country': buildExactCountryRegex(country) },
                  { 'pro.businessInfo.country': buildExactCountryRegex(country) },
                ],
              } as Record<string, unknown>,
            },
          ]
        : []),
      {
        $project: {
          serviceKey: {
            $let: {
              vars: { raw: { $trim: { input: { $ifNull: ['$proj.service', ''] } } } },
              in: { $cond: [{ $eq: ['$$raw', ''] }, '__unknown__', { $toLower: '$$raw' }] },
            },
          },
        },
      },
      { $group: { _id: '$serviceKey', favoritesCount: { $sum: 1 } } },
    ]);
    const favByService = new Map<string, number>();
    for (const r of favoriteRows) favByService.set(String(r._id), r.favoritesCount);

    const serviceViews = viewRows
      .map((r) => ({ serviceId: String(r._id || ''), views: r.views }))
      .sort((a, b) => b.views - a.views);

    // Canonical join: CMS landing slug ↔ service-configuration name (not raw toSlug alone).
    const [landings, serviceConfigs] = await Promise.all([
      CmsContent.find({ type: 'landing' }).select('slug title').lean(),
      ServiceConfiguration.find({}).select('service').lean(),
    ]);

    const viewsBySlug = new Map<string, number>();
    for (const v of serviceViews) {
      const key = String(v.serviceId || '').toLowerCase();
      if (!key) continue;
      viewsBySlug.set(key, (viewsBySlug.get(key) || 0) + v.views);
    }

    const landingSlugSet = new Set(
      landings.map((l: any) => String(l.slug || '').toLowerCase()).filter(Boolean)
    );
    const labelToSlug = new Map<string, string>();
    for (const landing of landings as any[]) {
      const slug = String(landing.slug || '').toLowerCase();
      if (!slug) continue;
      labelToSlug.set(slug, slug);
      const title = String(landing.title || '').trim();
      if (title) {
        labelToSlug.set(title.toLowerCase(), slug);
        const titleSlug = toSlug(title);
        if (titleSlug) labelToSlug.set(titleSlug, slug);
      }
    }
    for (const config of serviceConfigs as any[]) {
      const name = String(config.service || '').trim();
      if (!name) continue;
      const nameKey = name.toLowerCase();
      const nameSlug = toSlug(name);
      const resolved =
        labelToSlug.get(nameKey) ||
        (nameSlug ? labelToSlug.get(nameSlug) : undefined) ||
        (nameSlug && landingSlugSet.has(nameSlug) ? nameSlug : undefined);
      if (!resolved) continue;
      labelToSlug.set(nameKey, resolved);
      if (nameSlug) labelToSlug.set(nameSlug, resolved);
    }

    const resolveServiceSlug = (serviceKey: string, serviceLabel: string): string | null => {
      const key = String(serviceKey || '').toLowerCase();
      const label = String(serviceLabel || '').trim();
      const labelSlug = toSlug(label);
      return (
        labelToSlug.get(key) ||
        (label ? labelToSlug.get(label.toLowerCase()) : undefined) ||
        (labelSlug ? labelToSlug.get(labelSlug) : undefined) ||
        (labelSlug && landingSlugSet.has(labelSlug) ? labelSlug : undefined) ||
        (key && landingSlugSet.has(key) ? key : null)
      );
    };

    const serviceBookings = bookingRows
      .map((r) => {
        const serviceType = r._id === '__unknown__' ? 'Unknown' : String(r.serviceLabel || r._id || '');
        const slug = resolveServiceSlug(String(r._id || ''), serviceType);
        const views = slug ? viewsBySlug.get(slug) || 0 : 0;
        const base = deriveBookingMetrics(r, facts);
        const projectRate = projectRates.get(String(r._id));
        return {
          serviceType,
          serviceSlug: slug,
          views,
          projectViews: projectRate?.viewed ?? 0,
          bookingRate: country ? null : projectRate?.rate ?? null,
          ...base,
          completedCount: base.completedBookings,
          favoritesCount: favByService.get(String(r._id)) || 0,
        };
      })
      .sort((a, b) => (b.platformRevenue || 0) - (a.platformRevenue || 0) || b.bookingsCount - a.bookingsCount);

    return res.json({ success: true, data: { range: { from, to }, baseline, serviceViews, serviceBookings } });
  } catch (error) {
    console.error('KPI by-service error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI by service' } });
  }
};

// ---------- by subproject ----------

export const getKpiBySubproject = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const bookingCountryMatch = buildBookingCountryMatch(country);

    const grouped = await Booking.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, selectedSubprojectIndex: { $exists: true, $ne: null }, ...bookingCountryMatch } },
      { $lookup: { from: 'projects', localField: 'project', foreignField: '_id', as: 'proj' } },
      { $unwind: { path: '$proj', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          projectId: '$project',
          subIdx: '$selectedSubprojectIndex',
          subprojectName: {
            $let: {
              vars: { sp: { $arrayElemAt: ['$proj.subprojects', '$selectedSubprojectIndex'] } },
              in: { $ifNull: ['$$sp.name', { $concat: ['Subproject #', { $toString: '$selectedSubprojectIndex' }] }] },
            },
          },
          projectTitle: '$proj.title',
          executionDuration: { $let: { vars: { sp: { $arrayElemAt: ['$proj.subprojects', '$selectedSubprojectIndex'] } }, in: '$$sp.executionDuration' } },
          preparationDuration: { $let: { vars: { sp: { $arrayElemAt: ['$proj.subprojects', '$selectedSubprojectIndex'] } }, in: '$$sp.preparationDuration' } },
          bufferDuration: { $let: { vars: { sp: { $arrayElemAt: ['$proj.subprojects', '$selectedSubprojectIndex'] } }, in: '$$sp.bufferDuration' } },
          price: { $let: { vars: { sp: { $arrayElemAt: ['$proj.subprojects', '$selectedSubprojectIndex'] } }, in: '$$sp.pricing.amount' } },
          ...bookingMetricsProjection,
        },
      },
      {
        $group: {
          _id: { project: '$projectTitle', sub: '$subprojectName', projectId: '$projectId', subIdx: '$subIdx' },
          ...bookingMetricsAccumulators,
          execution: { $first: '$executionDuration' },
          preparation: { $first: '$preparationDuration' },
          buffer: { $first: '$bufferDuration' },
          price: { $first: '$price' },
        },
      },
    ]);

    const facts = await loadCohortFacts(grouped);
    const rows = grouped
      .map((r) => {
        const base = deriveBookingMetrics(r, facts);
        return {
          projectTitle: r._id.project,
          subprojectName: r._id.sub,
          ...base,
          completedCount: base.completedBookings,
          executionDuration: r.execution,
          preparationDuration: r.preparation,
          bufferDuration: r.buffer,
          price: r.price,
        };
      })
      .sort((a, b) => (b.bookingsCount || 0) - (a.bookingsCount || 0) || (b.totalRfqs || 0) - (a.totalRfqs || 0));

    return res.json({ success: true, data: { range: { from, to }, baseline, rows } });
  } catch (error) {
    console.error('KPI by-subproject error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI by subproject' } });
  }
};

// ---------- by professional ----------

export const getKpiByProfessional = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const bookingCountryMatch = buildBookingCountryMatch(country);

    const grouped = await Booking.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, professional: { $ne: null }, ...bookingCountryMatch } },
      { $project: { professional: 1, ...bookingMetricsProjection } },
      { $group: { _id: '$professional', ...bookingMetricsAccumulators } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'pro' } },
      { $unwind: { path: '$pro', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          professionalId: '$_id',
          name: { $ifNull: ['$pro.businessInfo.companyName', { $ifNull: ['$pro.name', { $ifNull: ['$pro.username', '$pro.email'] }] }] },
          email: '$pro.email',
          city: { $ifNull: ['$pro.businessInfo.city', '$pro.location.city'] },
          country: { $ifNull: ['$pro.location.country', '$pro.businessInfo.country'] },
          professionalLevel: '$pro.professionalLevel',
          createdProjects: { $size: { $ifNull: ['$pro.projects', []] } },
          suspendedAccount: { $cond: [{ $eq: ['$pro.suspended', true] }, 1, 0] },
          metrics: '$$ROOT',
        },
      },
    ]);

    const facts = await loadCohortFacts(grouped.map((row) => row.metrics));

    const favoriteRows = await Favorite.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to } } },
      { $lookup: { from: 'projects', localField: 'targetId', foreignField: '_id', as: 'proj' } },
      // A favorite project counts for the professional who offers it.
      { $group: {
        _id: { $toString: { $cond: [{ $eq: ['$targetType', 'project'] }, { $first: '$proj.professionalId' }, '$targetId'] } },
        favoritesCount: { $sum: 1 },
      } },
    ]);
    const favByPro = new Map<string, number>();
    for (const r of favoriteRows) favByPro.set(String(r._id), r.favoritesCount);

    const rows = grouped
      .map((r) => {
        const base = deriveBookingMetrics(r.metrics, facts);
        return {
          professionalId: r.professionalId,
          name: r.name,
          email: r.email,
          city: r.city,
          country: r.country,
          professionalLevel: r.professionalLevel,
          createdProjects: r.createdProjects,
          suspendedAccount: r.suspendedAccount,
          rfqsReceived: base.totalRfqs,
          ...base,
          completedCount: base.completedBookings,
          favoritesCount: favByPro.get(String(r.professionalId)) || 0,
        };
      })
      .sort((a, b) => (b.platformRevenue || 0) - (a.platformRevenue || 0) || (b.grossRevenue || 0) - (a.grossRevenue || 0) || (b.bookingsCount || 0) - (a.bookingsCount || 0));

    return res.json({ success: true, data: { range: { from, to }, baseline, rows } });
  } catch (error) {
    console.error('KPI by-professional error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI by professional' } });
  }
};

// ---------- by customer ----------

export const getKpiByCustomer = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const bookingCountryMatch = buildBookingCountryMatch(country);

    const grouped = await Booking.aggregate([
      { $match: { createdAt: { $gte: from, $lte: to }, customer: { $ne: null }, ...bookingCountryMatch } },
      { $project: { customer: 1, capturedAt: '$payment.capturedAt', ...bookingMetricsProjection } },
      {
        $group: {
          _id: '$customer',
          ...bookingMetricsAccumulators,
          paymentDurationsMs: { $push: { $cond: [{ $and: [{ $ifNull: ['$capturedAt', false] }, { $ifNull: ['$createdAt', false] }] }, { $subtract: ['$capturedAt', '$createdAt'] }, null] } },
        },
      },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'cust' } },
      { $unwind: { path: '$cust', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          customerId: '$_id',
          name: { $ifNull: ['$cust.name', { $ifNull: ['$cust.username', '$cust.email'] }] },
          email: '$cust.email',
          city: { $ifNull: ['$cust.location.city', '$cust.companyAddress.city'] },
          country: { $ifNull: ['$cust.location.country', '$cust.companyAddress.country'] },
          loyaltyLevel: { $ifNull: ['$cust.loyaltyTier', null] },
          avgPaymentTimeHours: {
            $let: {
              vars: { ds: { $filter: { input: '$paymentDurationsMs', as: 'd', cond: { $ne: ['$$d', null] } } } },
              in: { $cond: [{ $gt: [{ $size: '$$ds' }, 0] }, { $round: [{ $divide: [{ $avg: '$$ds' }, 1000 * 60 * 60] }, 1] }, null] },
            },
          },
          metrics: '$$ROOT',
        },
      },
    ]);

    const facts = await loadCohortFacts(grouped.map((row) => row.metrics));
    const rows = grouped
      .map((r) => {
        const base = deriveBookingMetrics(r.metrics, facts);
        return {
          customerId: r.customerId,
          name: r.name,
          email: r.email,
          city: r.city,
          country: r.country,
          loyaltyLevel: r.loyaltyLevel,
          avgPaymentTimeHours: r.avgPaymentTimeHours,
          rfqsCreated: base.totalRfqs,
          ...base,
          completedCount: base.completedBookings,
          grossSpend: base.grossRevenue,
        };
      })
      .sort((a, b) => (b.platformRevenue || 0) - (a.platformRevenue || 0) || (b.grossSpend || 0) - (a.grossSpend || 0) || (b.bookingsCount || 0) - (a.bookingsCount || 0));

    return res.json({ success: true, data: { range: { from, to }, baseline, rows } });
  } catch (error) {
    console.error('KPI by-customer error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute KPI by customer' } });
  }
};

// ---------- professional response times ----------

export const getKpiProfessionalResponse = async (req: Request, res: Response) => {
  try {
    const { from, to, baseline } = await parseKpiRange(req);
    const country = parseCountry(req);
    const bookingCountryMatch = buildBookingCountryMatch(country);
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '20'), 10) || 20, 1), 100);

    const rows = await Booking.aggregate([
      {
        $match: {
          createdAt: { $gte: from, $lte: to },
          professional: { $ne: null },
          ...bookingCountryMatch,
          $expr: QUOTATION_SENT_EXPR,
          $or: [
            { 'quote.submittedAt': { $type: 'date' } },
            { 'quoteVersions.0.createdAt': { $type: 'date' } },
          ],
        },
      },
      { $project: { professional: 1, createdAt: 1, firstQuoteAt: { $ifNull: [{ $arrayElemAt: ['$quoteVersions.createdAt', 0] }, '$quote.submittedAt'] } } },
      { $project: { professional: 1, ttfqHours: { $divide: [{ $subtract: ['$firstQuoteAt', '$createdAt'] }, 1000 * 60 * 60] } } },
      { $group: { _id: '$professional', avgHours: { $avg: '$ttfqHours' }, minHours: { $min: '$ttfqHours' }, maxHours: { $max: '$ttfqHours' }, quotesSent: { $sum: 1 } } },
      { $sort: { avgHours: 1 } },
      { $limit: limit },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'pro' } },
      { $unwind: { path: '$pro', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          professionalId: '$_id',
          name: '$pro.name',
          email: '$pro.email',
          city: '$pro.businessInfo.city',
          avgHours: { $round: ['$avgHours', 1] },
          minHours: { $round: ['$minHours', 1] },
          maxHours: { $round: ['$maxHours', 1] },
          quotesSent: 1,
        },
      },
    ]);

    return res.json({ success: true, data: { range: { from, to }, baseline, rows } });
  } catch (error) {
    console.error('KPI professional-response error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to compute professional response KPIs' } });
  }
};

// ---------- CSV/XLSX export ----------

export const exportKpiCsv = async (req: Request, res: Response) => {
  try {
    const section = String(req.query.section || 'region');
    const format = String(req.query.format || 'csv').toLowerCase();
    const { from, to, baseline } = await parseKpiRange(req);
    const dateSlug = `${from.toISOString().slice(0, 10)}_to_${to.toISOString().slice(0, 10)}`;

    let headers: string[] = [];
    let rows: unknown[][] = [];
    const filename = `fixtract-kpi-${section}-${dateSlug}.${format === 'xlsx' ? 'xlsx' : 'csv'}`;

    type Row = Record<string, number | string | null | undefined>;
    if (section === 'region') {
      const data = ((await captureJson(getKpiByRegion, req))?.data?.rows || []) as Row[];
      headers = ['City', 'Sign-ups', 'Service views', 'Total bookings', 'Completed bookings', 'Gross revenue excl. VAT (EUR)', 'Platform revenue excl. VAT (EUR)', 'Platform VAT (EUR)', 'Quotation conversion rate (%)', 'Dispute rate (%)', 'Warranty claim rate (%)', 'Refund rate (%)'];
      rows = data.map((r) => [r.city, r.signUps, r.views, r.totalBookings, r.completedBookings, Number(r.grossRevenue ?? 0).toFixed(2), Number(r.platformRevenue ?? 0).toFixed(2), Number(r.platformVat ?? 0).toFixed(2), r.quotationConversionRate, r.disputeRate, r.warrantyClaimRate, r.refundRate]);
    } else if (section === 'service') {
      const data = ((await captureJson(getKpiByService, req))?.data?.serviceBookings || []) as Row[];
      headers = ['Service type', 'Views', 'RFQs', 'Quotes sent', 'Bookings', 'Completed', 'Booking rate (%)', 'Gross revenue (EUR)', 'Platform revenue (EUR)', 'Quotation conversion (%)', 'Avg time to first quote (h)'];
      rows = data.map((r) => [r.serviceType, r.views ?? 0, r.totalRfqs, r.quotedCount, r.bookingsCount, r.completedCount, r.bookingRate ?? '', Number(r.grossRevenue ?? 0).toFixed(2), Number(r.platformRevenue ?? 0).toFixed(2), r.quotationConversionRate, r.avgTtfqHours ?? '']);
    } else if (section === 'service-views') {
      const data = ((await captureJson(getKpiByService, req))?.data?.serviceViews || []) as Row[];
      headers = ['Service slug', 'Views'];
      rows = data.map((r) => [r.serviceId, r.views]);
    } else if (section === 'subproject') {
      const data = ((await captureJson(getKpiBySubproject, req))?.data?.rows || []) as Row[];
      headers = ['Project', 'Subproject', 'RFQs', 'Bookings', 'Completed', 'Disputes', 'Refunds', 'Reschedules', 'Gross revenue (EUR)', 'Platform revenue (EUR)', 'Price'];
      rows = data.map((r) => [r.projectTitle, r.subprojectName, r.totalRfqs, r.bookingsCount, r.completedCount, r.disputeCount, r.refundCount, r.reschedulingCount, Number(r.grossRevenue ?? 0).toFixed(2), Number(r.platformRevenue ?? 0).toFixed(2), r.price]);
    } else if (section === 'professional') {
      const data = ((await captureJson(getKpiByProfessional, req))?.data?.rows || []) as Row[];
      headers = ['Name', 'Email', 'City', 'Level', 'Created projects', 'RFQs received', 'Quoted', 'Bookings', 'Completed', 'Disputes', 'Refunds', 'Reschedules', 'Avg TTFQ (h)', 'Avg review', 'Gross revenue (EUR)', 'Platform revenue (EUR)'];
      rows = data.map((r) => [r.name, r.email, r.city, r.professionalLevel, r.createdProjects, r.rfqsReceived, r.quotedCount, r.bookingsCount, r.completedCount, r.disputeCount, r.refundCount, r.reschedulingCount, r.avgTtfqHours, r.avgReviewScore, Number(r.grossRevenue ?? 0).toFixed(2), Number(r.platformRevenue ?? 0).toFixed(2)]);
    } else if (section === 'customer') {
      const data = ((await captureJson(getKpiByCustomer, req))?.data?.rows || []) as Row[];
      headers = ['Name', 'Email', 'City', 'Loyalty', 'RFQs', 'Bookings', 'Completed', 'Disputes', 'Refunds', 'Reschedules', 'Avg payment time (h)', 'Gross spend (EUR)', 'Platform revenue (EUR)'];
      rows = data.map((r) => [r.name, r.email, r.city, r.loyaltyLevel, r.rfqsCreated, r.bookingsCount, r.completedCount, r.disputeCount, r.refundCount, r.reschedulingCount, r.avgPaymentTimeHours, Number(r.grossSpend ?? 0).toFixed(2), Number(r.platformRevenue ?? 0).toFixed(2)]);
    } else if (section === 'response') {
      const data = ((await captureJson(getKpiProfessionalResponse, req))?.data?.rows || []) as Row[];
      headers = ['Professional', 'Email', 'City', 'Quotes sent', 'Avg hours', 'Min hours', 'Max hours'];
      rows = data.map((r) => [r.name || '', r.email || '', r.city || '', r.quotesSent, r.avgHours, r.minHours, r.maxHours]);
    } else {
      return res.status(400).json({ success: false, error: { code: 'BAD_SECTION', message: 'Unknown section' } });
    }

    if (format === 'xlsx') {
      const xlsxXml = buildSimpleXlsxLikeXml(headers, rows);
      res.setHeader('Content-Type', 'application/vnd.ms-excel; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/\.xlsx$/, '.xls')}"`);
      return res.send(xlsxXml);
    }

    const csv = buildCsv(headers, rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csv);
  } catch (error) {
    console.error('KPI export error:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to export KPI data' } });
  }
};

// Excel can open an XML Spreadsheet 2003 file; this avoids adding an xlsx dependency.
function buildSimpleXlsxLikeXml(headers: string[], rows: unknown[][]): string {
  const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const headerCells = headers.map((h) => `<Cell><Data ss:Type="String">${esc(h)}</Data></Cell>`).join('');
  const bodyRows = rows.map((row) => {
    const cells = row.map((v) => {
      const isNum = typeof v === 'number' && Number.isFinite(v);
      return `<Cell><Data ss:Type="${isNum ? 'Number' : 'String'}">${esc(v)}</Data></Cell>`;
    }).join('');
    return `<Row>${cells}</Row>`;
  }).join('');
  return `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Worksheet ss:Name="KPI"><Table><Row>${headerCells}</Row>${bodyRows}</Table></Worksheet>
</Workbook>`;
}

type CapturedPayload = { data?: Record<string, unknown>; success?: boolean; error?: { message?: string }; msg?: string };

async function captureJson(handler: (req: Request, res: Response) => Promise<unknown>, req: Request): Promise<CapturedPayload | null> {
  let captured: CapturedPayload | null = null;
  const state = { statusCode: 200 };
  const fakeRes: Partial<Response> = {
    setHeader: () => fakeRes as Response,
    status(code: number) { state.statusCode = code; return fakeRes as Response; },
    json(payload: CapturedPayload) { captured = payload; return fakeRes as Response; },
    send(payload: CapturedPayload) { captured = payload; return fakeRes as Response; },
  };
  await handler(req, fakeRes as Response);
  if (state.statusCode >= 400 || (captured && (captured as CapturedPayload).success === false)) {
    const message = (captured as CapturedPayload | null)?.error?.message
      || (captured as CapturedPayload | null)?.msg
      || `KPI handler failed with status ${state.statusCode}`;
    throw new Error(message);
  }
  return captured;
}

// ---------- background email report ----------

export const triggerKpiEmailReport = async (req: Request, res: Response) => {
  try {
    const adminUser = (req as Request & { admin?: { _id?: unknown; email?: unknown } }).admin;
    if (!adminUser?._id || !adminUser?.email) {
      return res.status(401).json({ success: false, msg: 'Admin authentication required' });
    }

    const { from, to, baseline } = await parseKpiRange(req);
    const adminId = String(adminUser._id);
    const adminEmail = String(adminUser.email);

    res.status(202).json({
      success: true,
      data: {
        queued: true,
        message: 'Report is being prepared and will be emailed to you.',
        range: { from: from.toISOString(), to: to.toISOString() },
      },
    });

    setImmediate(async () => {
      try {
        const buffer = await generateKpiPdf(from, to);
        const key = `kpi-reports/${adminId}/${new Date().toISOString().replace(/[:.]/g, '-')}.pdf`;
        const reportUrl = await uploadBufferToS3(buffer, key, 'application/pdf');
        await sendKpiReportEmail(adminEmail, { from, to, reportUrl });
      } catch (e) {
        console.error('KPI background report failed', e);
        try {
          await sendKpiReportEmail(adminEmail, { from, to, error: 'Report generation failed. Check server logs for details.' });
        } catch (innerErr) {
          console.error('Failed to send KPI failure email', innerErr);
        }
      }
    });
  } catch (error) {
    console.error('KPI email-report trigger error:', error);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to trigger report' } });
    }
  }
};
