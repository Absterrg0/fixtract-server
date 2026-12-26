import Booking from '../models/booking';
import ProjectView from '../models/projectView';
import type { PipelineStage } from 'mongoose';
import { BOOKED_STATUSES } from './bookingOrigin';
import { memberVisitorKey } from './pageVisitor';

export interface ProjectBookingRate {
  /** Visitors who opened a project page, counted once per project. */
  viewed: number;
  /** Of those, the ones who booked the project. */
  booked: number;
  /** booked / viewed in percent, never above 100. */
  rate: number;
}

/** What to split the rate by. `_id.project` is the project; `city` the viewer's or booking's city. */
export interface RateGroup {
  stages?: PipelineStage[];
  key: unknown;
}

interface RateQuery {
  from: Date;
  to: Date;
  viewMatch?: Record<string, unknown>;
  bookingMatch?: Record<string, unknown>;
  group?: RateGroup;
}

const TOTAL_KEY = 'total';
const pairKey = (project: unknown, visitor: string, group: unknown) => `${String(project)}|${visitor}|${String(group)}`;

/**
 * Projects booked / projects viewed.
 *
 * Both sides count a visitor once per project. Someone who booked must have
 * seen the project, so a booking without a recorded view (for example, viewed
 * before signing in) counts as viewed too. Views are recorded only since the
 * project view counter exists: older bookings have no views to compare with
 * and are left out. Without any recorded view the map is empty.
 */
export async function loadProjectBookingRates({
  from,
  to,
  viewMatch = {},
  bookingMatch = {},
  group = { key: TOTAL_KEY },
}: RateQuery): Promise<Map<string, ProjectBookingRate>> {
  const rates = new Map<string, ProjectBookingRate>();
  const firstView = await ProjectView.findOne().sort({ createdAt: 1 }).select('createdAt').lean();
  if (!firstView) return rates;
  const start = firstView.createdAt > from ? firstView.createdAt : from;
  if (start > to) return rates;

  const createdAt = { $gte: start, $lte: to };
  const groupKey = typeof group.key === 'string' ? { $literal: group.key } : group.key;
  const viewPairs = (match: Record<string, unknown> = {}): PipelineStage[] => [
    { $match: { $and: [{ createdAt }, viewMatch, match] } },
    { $group: { _id: { project: '$project', visitor: '$visitorKey' }, city: { $first: '$city' } } },
    ...(group.stages || []),
  ];

  const [viewRows, bookedRows] = await Promise.all([
    ProjectView.aggregate([...viewPairs(), { $group: { _id: groupKey, viewed: { $sum: 1 } } }] as PipelineStage[]),
    Booking.aggregate([
      { $match: { $and: [{ createdAt, project: { $ne: null }, status: { $in: BOOKED_STATUSES } }, bookingMatch] } },
      { $group: { _id: { project: '$project', customer: '$customer' }, city: { $first: '$location.city' } } },
      ...(group.stages || []),
      { $project: { group: groupKey } },
    ] as PipelineStage[]),
  ]);

  const recorded = new Set<string>();
  if (bookedRows.length > 0) {
    const seen = await ProjectView.aggregate([
      ...viewPairs({
        project: { $in: bookedRows.map((row) => row._id.project) },
        visitorKey: { $in: bookedRows.map((row) => memberVisitorKey(row._id.customer)) },
      }),
      { $project: { group: groupKey } },
    ] as PipelineStage[]);
    for (const row of seen) recorded.add(pairKey(row._id.project, row._id.visitor, row.group));
  }

  const ensure = (key: unknown) => {
    const id = String(key);
    if (!rates.has(id)) rates.set(id, { viewed: 0, booked: 0, rate: 0 });
    return rates.get(id)!;
  };
  for (const row of viewRows) ensure(row._id).viewed += row.viewed;
  for (const row of bookedRows) {
    const entry = ensure(row.group);
    entry.booked += 1;
    if (!recorded.has(pairKey(row._id.project, memberVisitorKey(row._id.customer), row.group))) entry.viewed += 1;
  }
  for (const entry of rates.values()) {
    entry.rate = entry.viewed > 0 ? Math.round((entry.booked / entry.viewed) * 1000) / 10 : 0;
  }
  return rates;
}

/** The overall rate, or null while no project view has been recorded. */
export async function loadProjectBookingRate(query: Omit<RateQuery, 'group'>): Promise<ProjectBookingRate | null> {
  return (await loadProjectBookingRates(query)).get(TOTAL_KEY) ?? null;
}
