import { beforeEach, describe, expect, it, vi } from "vitest";

// FT4-4.1: server-side paging of /api/search with the selected sort applied to
// the full filtered set BEFORE the page slice. Before round 4 the price and
// availability sorts were ignored (newest-first), so "Load more" could never
// continue a price order.

const mocks = vi.hoisted(() => ({
  projects: [] as any[],
  professionals: [] as any[],
  schedules: new Map<string, string>(),
  userPipelines: [] as any[][],
}));

vi.mock("../../models/user", () => ({
  default: {
    findById: vi.fn(() => ({ select: async () => null })),
    countDocuments: vi.fn(async () => 0),
    aggregate: vi.fn(async (pipeline: any[]) => {
      mocks.userPipelines.push(pipeline);
      return [{ results: [], total: [] }];
    }),
    find: vi.fn(() => ({
      select() { return this; },
      lean: async () => mocks.professionals,
    })),
  },
}));
vi.mock("../../models/project", () => {
  const runPipeline = (pipeline: any[]) => {
    if (pipeline.some((stage) => stage.$geoNear)) return [];
    let rows = [...mocks.projects];
    for (const stage of pipeline) {
      if (stage.$match && typeof stage.$match.status === "string") rows = rows.filter((row) => row.status === stage.$match.status);
      if (stage.$sort) {
        const entries = Object.entries(stage.$sort as Record<string, number>);
        rows.sort((a: any, b: any) => {
          for (const [field, direction] of entries) {
            const left = field === "_id" ? String(a._id) : a[field];
            const right = field === "_id" ? String(b._id) : b[field];
            if (left === right || +left === +right) continue;
            return (left > right ? 1 : -1) * direction;
          }
          return 0;
        });
      }
    }
    return rows;
  };
  return {
    default: {
      find: vi.fn(() => ({ sort() { return this; }, select() { return this; }, lean: async () => mocks.projects })),
      aggregate: vi.fn(async (pipeline: any[]) => runPipeline(pipeline)),
    },
  };
});
vi.mock("../../models/professionalLevelConfig", () => ({
  default: { getCurrentConfig: vi.fn(async () => ({ levels: [{ name: "New", order: 1, perks: { searchRankingBoost: 1 } }] })) },
}));
vi.mock("../../models/loyaltyConfig", () => ({ default: { getCurrentConfig: async () => ({ tiers: [] }) } }));
vi.mock("../../models/platformSettings", () => ({ default: { getCurrentConfig: async () => ({ commissionPercent: 10 }) } }));
vi.mock("../../utils/scheduleEngine", async (importOriginal) => ({
  isQuantityDerivedExecution: (await importOriginal<any>()).isQuantityDerivedExecution,
  resolveEffectiveScheduleTimeZone: vi.fn(() => "UTC"),
  buildProjectScheduleProposalsWithData: vi.fn(async (project: any) => {
    const scheduled = mocks.schedules.get(project._id.toString());
    if (scheduled === "fallback") return { earliestBookableDate: "2026-12-01T09:00:00.000Z", _debug: { usedFallback: true } };
    return { earliestBookableDate: scheduled || "2026-12-20T09:00:00.000Z" };
  }),
}));
vi.mock("../../handlers/Search/aggregateRatings", () => ({
  aggregateProfessionalRatings: vi.fn(async () => new Map()),
  aggregateProjectRatings: vi.fn(async (ids: any[]) => new Map(ids.map((id) => [id.toString(), { avgRating: 0, totalReviews: 0 }]))),
}));

import { Types } from "mongoose";
import { search } from "../../handlers/Search";
import { projectStartingPrice } from "../../utils/search/projectFilters";
import { sortProjectsForSearch, earliestRealBookableMillis } from "../../utils/search/projectSort";

const pro = new Types.ObjectId("507f1f77bcf86cd799439011");
const idOf = (n: number) => new Types.ObjectId(`507f1f77bcf86cd7994${String(n).padStart(5, "0")}`);
const fixedPackage = (amount: number | undefined) => ({ name: "p", pricing: { type: "fixed", amount }, executionDuration: { value: 2, unit: "hours" } });
const project = (n: number, details: any = {}) => ({
  _id: idOf(n),
  professionalId: pro,
  status: "published",
  createdAt: new Date(Date.UTC(2026, 0, 1 + n)),
  category: "Home",
  service: "Painting",
  title: `Project ${n}`,
  description: "d",
  distance: { address: "Brussels, Belgium", maxKmRange: 50 },
  subprojects: [fixedPackage(100 + ((n * 37) % 25) * 10)],
  ...details,
});

const execute = async (query: Record<string, unknown>) => {
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await search({ query: { type: "projects", limit: "10", ...query } } as any, response as any);
  expect(response.status).not.toHaveBeenCalledWith(500);
  return response.json.mock.calls[0][0];
};

/** All pages of a sort, as the "Load more" button requests them. */
const allPages = async (query: Record<string, unknown>) => {
  const first = await execute({ ...query, page: "1" });
  const ids = first.results.map((row: any) => String(row._id));
  for (let page = 2; page <= first.pagination.totalPages; page += 1) {
    const next = await execute({ ...query, page: String(page) });
    expect(next.pagination.total).toBe(first.pagination.total);
    ids.push(...next.results.map((row: any) => String(row._id)));
  }
  return { first, ids };
};

const priceOf = (id: string) => projectStartingPrice(mocks.projects.find((p) => String(p._id) === id));

describe("search paging with server-side sorts (FT4-4.1)", () => {
  beforeEach(() => {
    mocks.professionals = [{ _id: pro, name: "Pro", role: "professional", professionalStatus: "approved", professionalLevel: "New", adminTags: [], businessInfo: { timezone: "UTC" } }];
    mocks.projects = Array.from({ length: 25 }, (_, i) => project(i + 1));
    mocks.schedules = new Map();
    mocks.userPipelines = [];
  });

  it("returns 10 per page with the real total, and pages cover every project exactly once", async () => {
    const { first, ids } = await allPages({ sortBy: "newest" });
    expect(first.results).toHaveLength(10);
    expect(first.pagination).toEqual({ total: 25, page: 1, limit: 10, totalPages: 3 });
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
    // newest first
    expect(ids[0]).toBe(String(idOf(25)));
    expect(ids[24]).toBe(String(idOf(1)));
  });

  it("price_low orders the FULL result set by the from-price before slicing pages", async () => {
    mocks.projects.push(project(26, { subprojects: [fixedPackage(undefined)] })); // no recorded price
    const { ids } = await allPages({ sortBy: "price_low" });
    expect(ids).toHaveLength(26);
    const prices = ids.map(priceOf);
    expect(prices[25]).toBeNull(); // unpriced last
    const priced = prices.slice(0, 25) as number[];
    expect(priced).toEqual([...priced].sort((a, b) => a - b));
    // The globally cheapest project is on page 1 even though it is not among the 10 newest.
    expect(priced[0]).toBe(100);
  });

  it("price_high is the descending order, unpriced still last", async () => {
    mocks.projects.push(project(26, { subprojects: [] }));
    const { ids } = await allPages({ sortBy: "price_high" });
    const prices = ids.map(priceOf);
    expect(prices[prices.length - 1]).toBeNull();
    const priced = prices.slice(0, -1) as number[];
    expect(priced).toEqual([...priced].sort((a, b) => b - a));
  });

  it("availability orders by the earliest real bookable date; fallback dates go last", async () => {
    mocks.projects = Array.from({ length: 12 }, (_, i) => project(i + 1));
    mocks.schedules.set(String(idOf(7)), "2026-12-02T09:00:00.000Z");
    mocks.schedules.set(String(idOf(3)), "2026-12-05T09:00:00.000Z");
    mocks.schedules.set(String(idOf(11)), "fallback");
    const { ids } = await allPages({ sortBy: "availability" });
    expect(ids.slice(0, 2)).toEqual([String(idOf(7)), String(idOf(3))]);
    expect(ids[ids.length - 1]).toBe(String(idOf(11)));
    expect(new Set(ids).size).toBe(12);
  });

  it("a filter still applies across pages with a sort (price model filter + price sort)", async () => {
    mocks.projects.push(project(30, { subprojects: [{ name: "rfq", pricing: { type: "rfq", priceRange: { min: 5, max: 50 } } }] }));
    const { first, ids } = await allPages({ sortBy: "price_low", priceModel: "rfq" });
    expect(first.pagination.total).toBe(1);
    expect(ids).toEqual([String(idOf(30))]);
  });

  it("professional search sorts before $skip/$limit and always ends on _id", async () => {
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    for (const sortBy of ["price_low", "price_high", "newest", "relevant"]) {
      mocks.userPipelines = [];
      await search({ query: { type: "professionals", page: "2", limit: "10", sortBy } } as any, response as any);
      const facet = mocks.userPipelines[0].find((stage: any) => stage.$facet).$facet.results;
      const sortIndex = facet.findIndex((stage: any) => stage.$sort);
      const skipIndex = facet.findIndex((stage: any) => "$skip" in stage);
      expect(sortIndex).toBeGreaterThanOrEqual(0);
      expect(sortIndex).toBeLessThan(skipIndex);
      expect(facet[skipIndex].$skip).toBe(10);
      const keys = Object.keys(facet[sortIndex].$sort);
      expect(keys[keys.length - 1]).toBe("_id");
      if (sortBy.startsWith("price")) {
        expect(keys.slice(0, 2)).toEqual(["hourlyRateMissing", "hourlyRateSortKey"]);
        expect(facet[sortIndex].$sort.hourlyRateSortKey).toBe(sortBy === "price_low" ? 1 : -1);
      }
      if (sortBy === "newest") expect(keys[0]).toBe("createdAt");
    }
  });
});

describe("project sort helpers", () => {
  it("projectStartingPrice reads fixed, unit range/amount and RFQ minimums", () => {
    expect(projectStartingPrice({ subprojects: [fixedPackage(300), { pricing: { type: "unit", priceRange: { min: 12, max: 20 } } }, { pricing: { type: "unit", amount: 8 } }] })).toBe(8);
    expect(projectStartingPrice({ subprojects: [{ pricing: { type: "rfq", priceRange: { min: 50, max: 90 } } }] })).toBe(50);
    expect(projectStartingPrice({ subprojects: [{ pricing: { type: "rfq" } }] })).toBeNull();
    expect(projectStartingPrice({ pricing: { type: "fixed", amount: 70 } })).toBe(70);
    expect(projectStartingPrice({ subprojects: [fixedPackage(300), { pricing: { type: "unit", amount: 8 } }] }, ["fixed"])).toBe(300);
  });

  it("ties break newest-then-id so a page boundary is deterministic", () => {
    const a = { _id: "b", createdAt: "2026-01-01", subprojects: [fixedPackage(10)] };
    const b = { _id: "a", createdAt: "2026-01-01", subprojects: [fixedPackage(10)] };
    const c = { _id: "c", createdAt: "2026-02-01", subprojects: [fixedPackage(10)] };
    expect(sortProjectsForSearch([a, b, c], "price_low").map((p) => p._id)).toEqual(["c", "a", "b"]);
  });

  it("earliestRealBookableMillis ignores fallback and invalid dates", () => {
    expect(earliestRealBookableMillis([
      { earliestBookableDate: "2026-12-05T00:00:00Z" },
      { earliestBookableDate: "2026-12-01T00:00:00Z", _debug: { usedFallback: true } },
      { earliestBookableDate: "nope" },
      null,
    ])).toBe(Date.parse("2026-12-05T00:00:00Z"));
    expect(earliestRealBookableMillis([])).toBeNull();
  });
});
