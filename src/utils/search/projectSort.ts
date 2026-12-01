import { compareNullableNumbers, projectStartingPrice } from "./projectFilters";

/**
 * Explicit search sorts for projects (FT4-4.1). The search handler applies
 * them to the FULL filtered candidate set and only then slices the requested
 * page, so "Load more" continues the same global order. Before round 4 the
 * price and availability options fell through to newest-first: the sort a
 * customer picked was silently ignored.
 *
 * Relevance and popularity are ranked elsewhere (projectRelevance.ts and the
 * rating-based popularity sort); this covers the remaining options.
 */
export const EXPLICIT_PROJECT_SORTS = ["price_low", "price_high", "availability", "newest"] as const;
export type ExplicitProjectSort = (typeof EXPLICIT_PROJECT_SORTS)[number];

export const isExplicitProjectSort = (value: unknown): value is ExplicitProjectSort =>
  typeof value === "string" && (EXPLICIT_PROJECT_SORTS as readonly string[]).includes(value);

const createdAtMillis = (project: any) => {
  const time = new Date(project?.createdAt || 0).getTime();
  return Number.isFinite(time) ? time : 0;
};

/** Newest first, then a stable id order so pages never overlap or skip. */
const newestThenId = (a: any, b: any) =>
  createdAtMillis(b) - createdAtMillis(a) || String(a?._id).localeCompare(String(b?._id));

export function sortProjectsForSearch<T>(
  projects: T[],
  sortBy: ExplicitProjectSort,
  options: {
    /** Selected price-model filter: only those packages set the "from" price. */
    priceModels?: string[];
    /** Earliest real (non-fallback) bookable instant, ms since epoch. */
    earliestBookableMillis?: (project: T) => number | null | undefined;
  } = {},
): T[] {
  const sorted = [...projects];
  if (sortBy === "price_low" || sortBy === "price_high") {
    const direction = sortBy === "price_low" ? 1 : -1;
    const price = new Map(sorted.map((project) => [project, projectStartingPrice(project, options.priceModels)]));
    sorted.sort((a, b) => compareNullableNumbers(price.get(a), price.get(b), direction) || newestThenId(a, b));
  } else if (sortBy === "availability") {
    const earliest = options.earliestBookableMillis ?? (() => null);
    const key = new Map(sorted.map((project) => [project, earliest(project) ?? null]));
    sorted.sort((a, b) => compareNullableNumbers(key.get(a), key.get(b), 1) || newestThenId(a, b));
  } else {
    sorted.sort(newestThenId);
  }
  return sorted;
}

/** Earliest real bookable date over a project's proposals (fallback dates excluded). */
export function earliestRealBookableMillis(proposals: any[]): number | null {
  let earliest: number | null = null;
  for (const proposal of proposals) {
    if (!proposal?.earliestBookableDate || proposal?._debug?.usedFallback) continue;
    const time = new Date(proposal.earliestBookableDate).getTime();
    if (Number.isFinite(time) && (earliest === null || time < earliest)) earliest = time;
  }
  return earliest;
}

/**
 * The proposal behind a search card's "Available:" date and windows (round 4
 * staging O2). The booking wizard always books a package when the project has
 * packages, and only a package carries the preparation time, so the card uses
 * the package proposal with the earliest real bookable date — the same rule
 * the availability sort and date filter use. The project-level proposal is
 * used only for a project without packages (what the wizard books then).
 */
export function cardScheduleProposal(main: any, subprojectProposals: any[], hasPackages: boolean): any | null {
  const candidates = hasPackages ? subprojectProposals : [main];
  const earliest = earliestRealBookableMillis(candidates);
  if (earliest !== null) {
    return candidates.find((proposal) =>
      proposal?.earliestBookableDate &&
      !proposal?._debug?.usedFallback &&
      new Date(proposal.earliestBookableDate).getTime() === earliest
    ) ?? null;
  }
  // Nothing bookable in the scan window: keep the (fallback) date it reports.
  return candidates.find((proposal) => proposal?.earliestBookableDate) ?? null;
}

