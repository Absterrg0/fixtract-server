import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Booking from '../../models/booking';
import Favorite from '../../models/favorite';
import WarrantyClaim from '../../models/warrantyClaim';
import ProfileView from '../../models/profileView';
import Project from '../../models/project';
import { ACCEPTED_STATUSES, BOOKED_STATUSES, QUOTATION_SENT_EXPR, QUOTE_REQUEST_EXPR } from '../../utils/bookingOrigin';
import { escapeCsv } from '../../utils/csv';
import { maskAnonymizedUser } from '../../utils/accountAnonymity';
import { loadProfessionalPayments, professionalEarnings, refundedInRange } from '../../utils/paymentRevenue';
import { loadProjectBookingRate } from '../../utils/projectBookingRate';

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

type RangeKey = 'month' | '3months' | '12months' | 'all';

const subtractMonthsClamped = (base: Date, months: number): Date => {
  const d = new Date(base);
  const originalDay = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() - months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(originalDay, lastDay));
  return d;
};

const resolveRangeStart = (range: RangeKey): Date | null => {
  const now = new Date();
  switch (range) {
    case 'month':
      return new Date(now.getFullYear(), now.getMonth(), 1);
    case '3months':
      return subtractMonthsClamped(now, 3);
    case '12months':
      return subtractMonthsClamped(now, 12);
    case 'all':
    default:
      return null;
  }
};

/** Older project bookings name their professional only through the project. */
const ownBookings = async (userId: unknown, professionalId: mongoose.Types.ObjectId) => {
  const projectIds = await Project.find({ professionalId: String(userId) }).distinct('_id');
  return { projectIds, owned: { $or: [{ professional: professionalId }, { professional: null, project: { $in: projectIds } }] } };
};

export const getProfessionalDashboardStats = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const professionalId = new mongoose.Types.ObjectId(String(userId));
    const rangeParam = (req.query.range as string) || 'all';
    const range: RangeKey = (['month', '3months', '12months', 'all'] as RangeKey[]).includes(rangeParam as RangeKey)
      ? (rangeParam as RangeKey)
      : 'all';
    const startDate = resolveRangeStart(range);

    const now = new Date();
    const createdInRange = startDate ? { createdAt: { $gte: startDate } } : {};

    const { owned, projectIds } = await ownBookings(userId, professionalId);
    const bookingMatch = { $and: [owned, createdInRange] };
    const countIf = (...conditions: unknown[]) => ({ $sum: { $cond: [{ $and: conditions }, 1, 0] } });
    const breakdownFields = {
      bookingIds: { $push: '$_id' },
      bookings: { $sum: 1 },
      completed: countIf({ $eq: ['$status', 'completed'] }),
    };

    const [
      bookingCounts,
      payments,
      warrantyClaims,
      favoritesCount,
      views,
      projectRate,
      overdueAgg,
      serviceRows,
      projectRows,
    ] = await Promise.all([
      Booking.aggregate([
        { $match: bookingMatch },
        { $project: { status: 1, request: QUOTE_REQUEST_EXPR, quoted: QUOTATION_SENT_EXPR } },
        {
          $group: {
            _id: null,
            booked: countIf({ $in: ['$status', BOOKED_STATUSES] }),
            completed: countIf({ $eq: ['$status', 'completed'] }),
            cancelled: countIf({ $eq: ['$status', 'cancelled'] }),
            quoted: countIf('$quoted'),
            accepted: countIf('$quoted', { $in: ['$status', ACCEPTED_STATUSES] }),
            requests: countIf('$request'),
            requestsQuoted: countIf('$request', '$quoted'),
            requestsAccepted: countIf('$request', '$quoted', { $in: ['$status', ACCEPTED_STATUSES] }),
            requestsCompleted: countIf('$request', '$quoted', { $eq: ['$status', 'completed'] }),
          },
        },
      ]),
      loadProfessionalPayments(professionalId),
      WarrantyClaim.countDocuments({ professional: professionalId, ...createdInRange }),
      // A customer can save the professional or one of their projects.
      Favorite.countDocuments({
        $or: [
          { targetType: 'professional', targetId: professionalId },
          { targetType: 'project', targetId: { $in: projectIds } },
        ],
        ...createdInRange,
      }),
      ProfileView.countDocuments({ professional: professionalId, ...createdInRange }),
      loadProjectBookingRate({
        from: startDate ?? new Date(0),
        to: now,
        viewMatch: { professional: professionalId },
        bookingMatch: owned,
      }),
      Booking.aggregate([
        {
          $match: {
            $and: [bookingMatch, {
              status: 'completed',
              actualEndDate: { $ne: null },
              scheduledExecutionEndDate: { $ne: null },
            }],
          },
        },
        { $project: { overdueMs: { $subtract: ['$actualEndDate', '$scheduledExecutionEndDate'] } } },
        {
          $group: {
            _id: null,
            completedWithDeadline: { $sum: 1 },
            overdueCount: { $sum: { $cond: [{ $gt: ['$overdueMs', 0] }, 1, 0] } },
            totalOverdueMs: { $sum: { $cond: [{ $gt: ['$overdueMs', 0] }, '$overdueMs', 0] } },
          },
        },
      ]),
      Booking.aggregate([
        { $match: { $and: [bookingMatch, { 'rfqData.serviceType': { $exists: true, $ne: null } }] } },
        { $group: { _id: '$rfqData.serviceType', ...breakdownFields } },
      ]),
      Booking.aggregate([
        { $match: { $and: [bookingMatch, { project: { $exists: true, $ne: null } }] } },
        { $group: { _id: '$project', ...breakdownFields } },
        { $lookup: { from: 'projects', localField: '_id', foreignField: '_id', as: 'projectInfo' } },
        {
          $addFields: { title: { $ifNull: [{ $arrayElemAt: ['$projectInfo.title', 0] }, 'Untitled'] } },
        },
        { $project: { projectInfo: 0 } },
      ]),
    ]);

    const counts = bookingCounts[0] || {};
    const count = (key: string): number => Number(counts[key]) || 0;

    // Every charge of the ledger counts, so a milestone booking adds up all
    // its milestones and the extra costs the customer paid.
    const netByBooking = new Map<string, number>();
    const months = new Map<string, { revenue: number; bookings: Set<string> }>();
    const paidBookings = new Set<string>();
    let gross = 0;
    let net = 0;
    let refundTotal = 0;
    for (const payment of payments) {
      refundTotal += refundedInRange(payment, startDate, now);
      const earned = professionalEarnings(payment);
      if (!(earned.gross > 0 || earned.net > 0)) continue;
      const bookingId = String(payment.booking);
      netByBooking.set(bookingId, (netByBooking.get(bookingId) || 0) + earned.net);
      if (!earned.receivedAt || (startDate && earned.receivedAt < startDate)) continue;
      gross += earned.gross;
      net += earned.net;
      paidBookings.add(bookingId);
      const month = earned.receivedAt.toISOString().slice(0, 7);
      const entry = months.get(month) ?? { revenue: 0, bookings: new Set<string>() };
      entry.revenue += earned.net;
      entry.bookings.add(bookingId);
      months.set(month, entry);
    }
    const monthlyRevenue = Array.from(months, ([month, entry]) => ({
      month,
      revenue: round2(entry.revenue),
      bookings: entry.bookings.size,
    })).sort((a, b) => a.month.localeCompare(b.month));
    const topByRevenue = (rows: any[]) => rows
      .map((row) => ({
        ...row,
        revenue: round2(row.bookingIds.reduce((total: number, id: unknown) => total + (netByBooking.get(String(id)) || 0), 0)),
      }))
      .sort((a, b) => b.revenue - a.revenue || b.bookings - a.bookings)
      .slice(0, 10);

    const conversionRate = count('quoted') > 0 ? Math.round((count('accepted') / count('quoted')) * 100) : 0;
    const avgBookingValue = paidBookings.size > 0 ? round2(gross / paidBookings.size) : 0;

    const completedWithDeadline = overdueAgg[0]?.completedWithDeadline || 0;
    const overdueCount = overdueAgg[0]?.overdueCount || 0;
    const totalOverdueMs = overdueAgg[0]?.totalOverdueMs || 0;
    const overdueRate = completedWithDeadline > 0
      ? Math.round((overdueCount / completedWithDeadline) * 1000) / 10
      : 0;
    const avgOverdueDays = overdueCount > 0
      ? Math.round((totalOverdueMs / overdueCount / (1000 * 60 * 60 * 24)) * 10) / 10
      : 0;

    return res.json({
      success: true,
      data: {
        range,
        kpis: {
          totalBookings: count('booked'),
          completedBookings: count('completed'),
          cancelledBookings: count('cancelled'),
          quotesSent: count('quoted'),
          quotesAccepted: count('accepted'),
          conversionRate,
          revenueGross: round2(gross),
          revenueNet: round2(net),
          avgBookingValue,
          refundTotal: round2(refundTotal),
          warrantyClaims,
          favorites: favoritesCount,
          views,
          projectViews: projectRate?.viewed ?? 0,
          // Null until project page views have been recorded.
          bookingRate: projectRate?.rate ?? null,
          overdueRate,
          avgOverdueDays,
        },
        funnel: {
          rfq: count('requests'),
          quoted: count('requestsQuoted'),
          accepted: count('requestsAccepted'),
          completed: count('requestsCompleted'),
        },
        monthlyRevenue,
        serviceBreakdown: topByRevenue(serviceRows).map((row) => ({
          service: row._id,
          bookings: row.bookings,
          revenue: row.revenue,
          completed: row.completed,
        })),
        projectBreakdown: topByRevenue(projectRows).map((row) => ({
          projectId: String(row._id),
          title: row.title,
          bookings: row.bookings,
          revenue: row.revenue,
          completed: row.completed,
        })),
      },
    });
  } catch (error: any) {
    console.error('Error fetching professional dashboard stats:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to fetch dashboard stats' },
    });
  }
};

export const getProfessionalDashboardBookings = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?._id;
    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const professionalId = new mongoose.Types.ObjectId(String(userId));
    const rangeParam = (req.query.range as string) || 'all';
    const range: RangeKey = (['month', '3months', '12months', 'all'] as RangeKey[]).includes(rangeParam as RangeKey)
      ? (rangeParam as RangeKey)
      : 'all';
    const startDate = resolveRangeStart(range);
    const format = (req.query.format as string) === 'csv' ? 'csv' : 'json';
    const parsedLimit = parseInt((req.query.limit as string) || '200', 10);
    const safeLimit = Number.isNaN(parsedLimit) ? 200 : parsedLimit;
    const limit = Math.min(Math.max(safeLimit, 1), 1000);

    const { owned } = await ownBookings(userId, professionalId);
    const match = { $and: [owned, startDate ? { createdAt: { $gte: startDate } } : {}] };

    const bookings = await Booking.find(match)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('project', 'title')
      .populate('customer', 'name email isAnonymized deletedAt')
      .select('bookingNumber status createdAt scheduledStartDate scheduledExecutionEndDate actualEndDate payment rfqData project customer')
      .lean();

    // The same payments as the figures above the table: every milestone and
    // paid extra cost, once it was paid out, less refunds.
    const earnedByBooking = new Map<string, { gross: number; net: number }>();
    for (const payment of await loadProfessionalPayments(professionalId)) {
      const earned = professionalEarnings(payment);
      const entry = earnedByBooking.get(String(payment.booking)) ?? { gross: 0, net: 0 };
      earnedByBooking.set(String(payment.booking), { gross: entry.gross + earned.gross, net: entry.net + earned.net });
    }

    const rows = bookings.map((b: any) => {
      const customer = maskAnonymizedUser(b.customer);
      const earned = earnedByBooking.get(String(b._id));
      return {
        bookingNumber: b.bookingNumber || b._id?.toString(),
        createdAt: b.createdAt,
        status: b.status,
        service: b.rfqData?.serviceType || '',
        project: b.project?.title || '',
        customer: customer?.name || '',
        scheduledStart: b.scheduledStartDate || null,
        scheduledEnd: b.scheduledExecutionEndDate || null,
        completedAt: b.actualEndDate || null,
        gross: round2(earned?.gross ?? 0),
        net: round2(earned?.net ?? 0),
        paymentStatus: b.payment?.status || '',
        overdue:
          b.status === 'completed' &&
          b.actualEndDate &&
          b.scheduledExecutionEndDate &&
          new Date(b.actualEndDate) > new Date(b.scheduledExecutionEndDate),
      };
    });

    if (format === 'csv') {
      const headers = [
        'Booking #',
        'Created',
        'Status',
        'Service',
        'Project',
        'Customer',
        'Scheduled Start',
        'Scheduled End',
        'Completed',
        'Gross (EUR)',
        'Net (EUR)',
        'Payment Status',
        'Overdue',
      ];
      const lines = [headers.map(escapeCsv).join(',')];
      for (const r of rows) {
        lines.push([
          r.bookingNumber,
          r.createdAt ? new Date(r.createdAt).toISOString() : '',
          r.status,
          r.service,
          r.project,
          r.customer,
          r.scheduledStart ? new Date(r.scheduledStart).toISOString() : '',
          r.scheduledEnd ? new Date(r.scheduledEnd).toISOString() : '',
          r.completedAt ? new Date(r.completedAt).toISOString() : '',
          r.gross.toFixed(2),
          r.net.toFixed(2),
          r.paymentStatus,
          r.overdue ? 'yes' : 'no',
        ].map(escapeCsv).join(','));
      }
      const csv = lines.join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="fixtract-bookings-${range}-${new Date().toISOString().slice(0, 10)}.csv"`
      );
      return res.send(csv);
    }

    return res.json({ success: true, data: { range, count: rows.length, bookings: rows } });
  } catch (error: any) {
    console.error('Error fetching professional dashboard bookings:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to fetch bookings' },
    });
  }
};
