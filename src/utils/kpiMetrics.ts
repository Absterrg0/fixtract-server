import { Types } from 'mongoose';
import Booking from '../models/booking';
import Favorite from '../models/favorite';
import ServiceView from '../models/serviceView';
import User from '../models/user';
import WarrantyClaim from '../models/warrantyClaim';
import { STRIPE_CONFIG } from '../services/stripe';
import { RECORDED_CUSTOMER_REVIEW_EXPR, RECORDED_CUSTOMER_REVIEW_FILTER, RECORDED_DISPUTE_EXPR } from './bookingActivity';
import { BOOKED_STATUSES, QUOTATION_SENT_EXPR, QUOTE_REQUEST_EXPR } from './bookingOrigin';
import { loadRevenueByBooking, loadRevenueInRange, sumRevenue, type RevenueTotals } from './paymentRevenue';
import { loadProjectBookingRate, loadProjectBookingRates } from './projectBookingRate';

/**
 * Admin KPI calculations, shared by the dashboard and its PDF report.
 *
 * Every rate is a share of the bookings created in the period, so it cannot
 * pass 100%. Revenue comes from the payment ledger (see paymentRevenue).
 */

export const REPORTING_CURRENCY = STRIPE_CONFIG.defaultCurrency || 'EUR';

export interface KpiQuery {
  from: Date;
  to: Date;
  country?: string | null;
}

export const buildExactCountryRegex = (country: string): RegExp => {
  const escaped = country.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}$`, 'i');
};

export const buildBookingCountryMatch = (country: string | null): Record<string, unknown> => {
  if (!country) return {};
  return { 'location.country': { $regex: buildExactCountryRegex(country) } };
};

export const buildUserCountryMatch = (country: string | null) => {
  if (!country) return {};
  const rx = buildExactCountryRegex(country);
  return {
    $or: [
      { 'location.country': rx },
      { 'companyAddress.country': rx },
      { 'businessInfo.country': rx },
    ],
  };
};

const userCityExpr = {
  $let: {
    vars: {
      candidates: {
        $filter: {
          input: [
            { $trim: { input: { $ifNull: ['$location.city', ''] } } },
            { $trim: { input: { $ifNull: ['$companyAddress.city', ''] } } },
            { $trim: { input: { $ifNull: ['$businessInfo.city', ''] } } },
          ],
          as: 'c',
          cond: { $and: [{ $ne: ['$$c', null] }, { $ne: ['$$c', ''] }] },
        },
      },
    },
    in: {
      $let: {
        vars: { raw: { $arrayElemAt: ['$$candidates', 0] } },
        in: {
          $cond: [
            { $or: [{ $eq: ['$$raw', null] }, { $eq: ['$$raw', ''] }] },
            '__unknown__',
            { $toLower: '$$raw' },
          ],
        },
      },
    },
  },
};

const firstQuoteAtExpr = { $ifNull: [{ $arrayElemAt: ['$quoteVersions.createdAt', 0] }, '$quote.submittedAt'] };
const reviewAvgExpr = {
  $avg: [
    { $ifNull: ['$customerReview.communicationLevel', null] },
    { $ifNull: ['$customerReview.valueOfDelivery', null] },
    { $ifNull: ['$customerReview.qualityOfService', null] },
  ],
};

export const bookingMetricsProjection = {
  status: 1,
  createdAt: 1,
  paymentStatus: '$payment.status',
  rescheduleRequestAt: '$rescheduleRequest.requestedAt',
  noShowAt: '$noShow.markedAt',
  // Legacy schema defaults stored phantom timestamps on every booking; count recorded activity only.
  // Follows hasRecordedDispute (actor evidence), so an undated recorded dispute still counts.
  disputeRecorded: { $cond: [RECORDED_DISPUTE_EXPR, true, false] },
  reviewedAt: { $cond: [RECORDED_CUSTOMER_REVIEW_EXPR, '$customerReview.reviewedAt', null] },
  reviewAvg: reviewAvgExpr,
  isRfq: QUOTE_REQUEST_EXPR,
  quoted: QUOTATION_SENT_EXPR,
  firstQuoteAt: firstQuoteAtExpr,
  scheduledStartDate: 1,
  actualStartDate: 1,
  scheduledExecutionEndDate: 1,
  actualEndDate: 1,
};

export const bookingMetricsAccumulators = {
  bookingIds: { $push: '$_id' },
  totalBookings: { $sum: 1 },
  totalRfqs: { $sum: { $cond: ['$isRfq', 1, 0] } },
  completedBookings: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
  quotedCount: { $sum: { $cond: ['$quoted', 1, 0] } },
  answeredRfqs: { $sum: { $cond: [{ $and: ['$isRfq', '$quoted'] }, 1, 0] } },
  convertedQuotes: { $sum: { $cond: [{ $and: ['$quoted', { $in: ['$status', BOOKED_STATUSES] }] }, 1, 0] } },
  bookingsCount: { $sum: { $cond: [{ $in: ['$status', BOOKED_STATUSES] }, 1, 0] } },
  disputeCount: { $sum: { $cond: ['$disputeRecorded', 1, 0] } },
  noShowCount: { $sum: { $cond: [{ $ifNull: ['$noShowAt', false] }, 1, 0] } },
  refundCount: { $sum: { $cond: [{ $in: ['$paymentStatus', ['refunded', 'partially_refunded']] }, 1, 0] } },
  reschedulingCount: { $sum: { $cond: [{ $ifNull: ['$rescheduleRequestAt', false] }, 1, 0] } },
  reviewCount: { $sum: { $cond: [{ $ifNull: ['$reviewedAt', false] }, 1, 0] } },
  avgReviewScore: { $avg: { $cond: [{ $ifNull: ['$reviewedAt', false] }, '$reviewAvg', null] } },
  avgTtfqHours: { $avg: { $cond: [{ $and: ['$quoted', { $ne: [{ $ifNull: ['$firstQuoteAt', null] }, null] }] }, { $divide: [{ $subtract: ['$firstQuoteAt', '$createdAt'] }, 1000 * 60 * 60] }, null] } },
  startOverdueEligible: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$scheduledStartDate', false] }] }, 1, 0] } },
  startOverdueCount: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$actualStartDate', false] }, { $ifNull: ['$scheduledStartDate', false] }, { $gt: [{ $subtract: ['$actualStartDate', '$scheduledStartDate'] }, 0] }] }, 1, 0] } },
  startOverdueDaysSum: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$actualStartDate', false] }, { $ifNull: ['$scheduledStartDate', false] }, { $gt: [{ $subtract: ['$actualStartDate', '$scheduledStartDate'] }, 0] }] }, { $divide: [{ $subtract: ['$actualStartDate', '$scheduledStartDate'] }, 1000 * 60 * 60 * 24] }, 0] } },
  completionOverdueEligible: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$scheduledExecutionEndDate', false] }] }, 1, 0] } },
  completionOverdueCount: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$actualEndDate', false] }, { $ifNull: ['$scheduledExecutionEndDate', false] }, { $gt: [{ $subtract: ['$actualEndDate', '$scheduledExecutionEndDate'] }, 0] }] }, 1, 0] } },
  completionOverdueDaysSum: { $sum: { $cond: [{ $and: [{ $in: ['$status', ['completed', 'professional_completed', 'in_progress']] }, { $ifNull: ['$actualEndDate', false] }, { $ifNull: ['$scheduledExecutionEndDate', false] }, { $gt: [{ $subtract: ['$actualEndDate', '$scheduledExecutionEndDate'] }, 0] }] }, { $divide: [{ $subtract: ['$actualEndDate', '$scheduledExecutionEndDate'] }, 1000 * 60 * 60 * 24] }, 0] } },
};

const HOUR_MS = 1000 * 60 * 60;

export const safeRate = (numer: number, denom: number): number => (denom > 0 ? (numer / denom) * 100 : 0);
export const round1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const formatCity = (key: string): string => (key === '__unknown__' ? 'Unknown' : key);

interface WarrantyFacts {
  claims: number;
  /** Hours until the professional's proposal, per answered claim. */
  responseHours: number[];
}

export interface CohortFacts {
  revenue: Map<string, RevenueTotals>;
  warranty: Map<string, WarrantyFacts>;
}

type GroupRow = Record<string, any>;

/** Payments and warranty claims of the bookings in the given metric groups. */
export async function loadCohortFacts(groups: GroupRow[]): Promise<CohortFacts> {
  const ids: Types.ObjectId[] = groups.flatMap((group) => group.bookingIds || []);
  const [revenue, claims] = await Promise.all([
    loadRevenueByBooking(ids, REPORTING_CURRENCY),
    ids.length > 0
      ? WarrantyClaim.find({ booking: { $in: ids } }).select('booking openedAt proposal.proposedAt').lean()
      : [],
  ]);
  const warranty = new Map<string, WarrantyFacts>();
  for (const claim of claims as any[]) {
    const key = String(claim.booking);
    const facts = warranty.get(key) ?? { claims: 0, responseHours: [] };
    facts.claims += 1;
    if (claim.proposal?.proposedAt && claim.openedAt) {
      facts.responseHours.push((claim.proposal.proposedAt.getTime() - claim.openedAt.getTime()) / HOUR_MS);
    }
    warranty.set(key, facts);
  }
  return { revenue, warranty };
}

const average = (values: number[]): number | null =>
  values.length > 0 ? values.reduce((total, value) => total + value, 0) / values.length : null;

/** Counts, rates and revenue of one group built with `bookingMetricsAccumulators`. */
export const deriveBookingMetrics = (group: GroupRow, facts: CohortFacts) => {
  const count = (key: string): number => Number(group[key]) || 0;
  const bookingIds: unknown[] = group.bookingIds || [];
  const totalBookings = count('totalBookings');
  const ofBookings = (value: number) => round1(safeRate(value, totalBookings));
  const averageOverdue = (days: string, overdue: string) =>
    round1(count(overdue) > 0 ? count(days) / count(overdue) : null);
  const warranty = bookingIds.map((id) => facts.warranty.get(String(id))).filter((entry): entry is WarrantyFacts => Boolean(entry));
  const { grossRevenue, platformRevenue, platformVat, refundAmount } = sumRevenue(facts.revenue, bookingIds);

  return {
    totalBookings,
    completedBookings: count('completedBookings'),
    totalRfqs: count('totalRfqs'),
    quotedCount: count('quotedCount'),
    bookingsCount: count('bookingsCount'),
    disputeCount: count('disputeCount'),
    noShowCount: count('noShowCount'),
    refundCount: count('refundCount'),
    reschedulingCount: count('reschedulingCount'),
    reviewCount: count('reviewCount'),
    warrantyCount: warranty.reduce((total, entry) => total + entry.claims, 0),
    grossRevenue,
    platformRevenue,
    platformVat,
    refundAmount,
    avgTtfqHours: round1(group.avgTtfqHours),
    avgReviewScore: round1(group.avgReviewScore),
    avgWarrantyResponseHours: round1(average(warranty.flatMap((entry) => entry.responseHours))),
    quoteResponseRate: round1(safeRate(count('answeredRfqs'), count('totalRfqs'))),
    quotationConversionRate: round1(safeRate(count('convertedQuotes'), count('quotedCount'))),
    disputeRate: ofBookings(count('disputeCount')),
    noShowRate: ofBookings(count('noShowCount')),
    refundRate: ofBookings(count('refundCount')),
    reschedulingRate: ofBookings(count('reschedulingCount')),
    warrantyClaimRate: ofBookings(warranty.length),
    startOverdueRate: round1(safeRate(count('startOverdueCount'), count('startOverdueEligible'))),
    avgStartOverdueDays: averageOverdue('startOverdueDaysSum', 'startOverdueCount'),
    completionOverdueRate: round1(safeRate(count('completionOverdueCount'), count('completionOverdueEligible'))),
    avgCompletionOverdueDays: averageOverdue('completionOverdueDaysSum', 'completionOverdueCount'),
  };
};

const viewCountryMatch = (country?: string | null): Record<string, unknown> =>
  country ? { country: buildExactCountryRegex(country) } : {};

/** Users who saved a favorite, narrowed to a country. */
const favoriteUserStages = (country?: string | null): any[] => [
  { $lookup: { from: 'users', localField: 'user', foreignField: '_id', as: 'u' } },
  { $unwind: '$u' },
  { $replaceRoot: { newRoot: '$u' } },
  { $match: buildUserCountryMatch(country ?? null) },
];

export async function computeKpiSummary({ from, to, country = null }: KpiQuery) {
  const range = { $gte: from, $lte: to };
  const bookingMatch = buildBookingCountryMatch(country);
  const [signUps, groups, revenue, reviews, favorites, views, projectRate, warrantyClaims] = await Promise.all([
    User.countDocuments({ role: { $in: ['customer', 'professional'] }, createdAt: range, ...buildUserCountryMatch(country) }),
    Booking.aggregate([
      { $match: { createdAt: range, ...bookingMatch } },
      { $project: bookingMetricsProjection },
      { $group: { _id: null, ...bookingMetricsAccumulators } },
    ]),
    loadRevenueInRange({ from, to, currency: REPORTING_CURRENCY, bookingMatch }),
    Booking.aggregate([
      { $match: { ...RECORDED_CUSTOMER_REVIEW_FILTER, 'customerReview.reviewedAt': range, ...bookingMatch } },
      { $group: { _id: null, count: { $sum: 1 }, avgScore: { $avg: reviewAvgExpr } } },
    ]),
    Favorite.aggregate([{ $match: { createdAt: range } }, ...favoriteUserStages(country), { $count: 'total' }]),
    ServiceView.countDocuments({ createdAt: range, ...viewCountryMatch(country) }),
    loadProjectBookingRate({ from, to, bookingMatch, viewMatch: viewCountryMatch(country) }),
    WarrantyClaim.find({ openedAt: range, 'proposal.proposedAt': { $type: 'date' } })
      .select('booking openedAt proposal.proposedAt')
      .populate({ path: 'booking', select: '_id', match: bookingMatch })
      .lean(),
  ]);

  const metrics = deriveBookingMetrics(groups[0] || {}, await loadCohortFacts(groups));
  const warrantyHours = (warrantyClaims as any[])
    .filter((claim) => !country || claim.booking)
    .map((claim) => (claim.proposal.proposedAt.getTime() - claim.openedAt.getTime()) / HOUR_MS);

  return {
    signUps,
    totalBookings: metrics.totalBookings,
    completedBookings: metrics.completedBookings,
    ...revenue,
    disputeRate: metrics.disputeRate,
    warrantyClaimRate: metrics.warrantyClaimRate,
    refundRate: metrics.refundRate,
    avgTimeToFirstQuoteHours: metrics.avgTtfqHours,
    quotedBookingsCount: metrics.quotedCount,
    views,
    projectViews: projectRate?.viewed ?? 0,
    noShowRate: metrics.noShowRate,
    rfqCount: metrics.totalRfqs,
    quotationResponseRate: metrics.quoteResponseRate,
    quotationConversionRate: metrics.quotationConversionRate,
    // Visitors who are not signed in have no country, so their views would be missing.
    bookingRate: country ? null : projectRate?.rate ?? null,
    reviewsCount: reviews[0]?.count || 0,
    avgReviewScore: round1(reviews[0]?.avgScore),
    favoritesCount: favorites[0]?.total || 0,
    avgWarrantyResponseTimeHours: round1(average(warrantyHours)),
    reschedulingRate: metrics.reschedulingRate,
    startOverdueRate: metrics.startOverdueRate,
    avgStartOverdueDays: metrics.avgStartOverdueDays,
    completionOverdueRate: metrics.completionOverdueRate,
    avgCompletionOverdueDays: metrics.avgCompletionOverdueDays,
  };
}

const normalizedCity = (field: string) => ({
  $let: {
    vars: { city: { $toLower: { $trim: { input: { $ifNull: [field, ''] } } } } },
    in: { $cond: [{ $eq: ['$$city', ''] }, '__unknown__', '$$city'] },
  },
});

export async function computeKpiByRegion({ from, to, country = null }: KpiQuery) {
  const range = { $gte: from, $lte: to };
  const bookingMatch = buildBookingCountryMatch(country);
  const [userRows, viewRows, bookingRows, favoriteRows, projectRates] = await Promise.all([
    User.aggregate([
      { $match: { role: { $in: ['customer', 'professional'] }, createdAt: range, ...buildUserCountryMatch(country) } },
      { $group: { _id: userCityExpr, signUps: { $sum: 1 } } },
    ]),
    ServiceView.aggregate([
      { $match: { createdAt: range, ...viewCountryMatch(country) } },
      { $group: { _id: normalizedCity('$city'), views: { $sum: 1 } } },
    ]),
    Booking.aggregate([
      { $match: { createdAt: range, ...bookingMatch } },
      { $project: { city: normalizedCity('$location.city'), ...bookingMetricsProjection } },
      { $group: { _id: '$city', ...bookingMetricsAccumulators } },
    ]),
    Favorite.aggregate([
      { $match: { createdAt: range } },
      ...favoriteUserStages(country),
      { $group: { _id: userCityExpr, favoritesCount: { $sum: 1 } } },
    ]),
    loadProjectBookingRates({
      from, to, bookingMatch, viewMatch: viewCountryMatch(country), group: { key: normalizedCity('$city') },
    }),
  ]);
  const facts = await loadCohortFacts(bookingRows);

  const signUps = new Map(userRows.map((row) => [String(row._id), row.signUps as number]));
  const views = new Map(viewRows.map((row) => [String(row._id), row.views as number]));
  const favorites = new Map(favoriteRows.map((row) => [String(row._id), row.favoritesCount as number]));
  const bookings = new Map(bookingRows.map((row) => [String(row._id), row as GroupRow]));
  const cities = new Set([...signUps.keys(), ...views.keys(), ...favorites.keys(), ...bookings.keys(), ...projectRates.keys()]);

  return Array.from(cities)
    .map((city) => {
      const metrics = deriveBookingMetrics(bookings.get(city) || {}, facts);
      return {
        city: formatCity(city),
        signUps: signUps.get(city) || 0,
        views: views.get(city) || 0,
        projectViews: projectRates.get(city)?.viewed ?? 0,
        favoritesCount: favorites.get(city) || 0,
        ...metrics,
      };
    })
    .sort((a, b) => b.grossRevenue - a.grossRevenue || b.totalBookings - a.totalBookings);
}
