/**
 * "Translate all existing content" for the CMS.
 *
 * CMS auto-translation runs when an original is created or saved. Content
 * written before the feature was deployed (or while AZURE_TRANSLATOR_KEY was
 * not set) therefore has no nl/fr version until someone re-saves it. The
 * backfill queues every original that still needs a translation, using the
 * same machinery as a save:
 *
 * 1. `syncCmsTranslations(..., { translate: false })` per original (no
 *    provider call) decides which locales are missing or stale;
 * 2. originals with pending locales get `translationRun.requested`;
 * 3. one background drain processes the requested originals one by one with
 *    the regular lease ({@link processCmsTranslationQueue}). Whatever is left
 *    when the time budget runs out is picked up by the next drain (the admin
 *    overview read schedules one) or by the maintenance script.
 *
 * Idempotent: originals whose translations are up to date are not queued, and
 * manual translations are never overwritten (no force).
 */
import CmsContent from "../../models/cmsContent";
import { isTranslatorConfigured } from "./azureTranslator";
import {
  computeSourceHash,
  syncCmsTranslations,
  targetLocalesFor,
  translationErrorMessage,
  type TranslationErrorCode,
} from "./syncTranslations";
import { processCmsTranslationQueue, TRANSLATION_INVOCATION_BUDGET_MS } from "./translationQueue";
import { MAX_FAILURE_EXAMPLES, type TranslationFailureGroup } from "../translation/failures";

const NO_TIMESTAMPS = { timestamps: false } as const;

/** Originals: neither a machine translation nor a translation of another doc. */
export const CMS_ORIGINAL_FILTER = { autoTranslated: { $ne: true }, translatedFrom: null } as const;

export interface CmsBackfillQueueSummary {
  sources: number;
  queued: number;
}

/** Marks every original with a missing/stale translation as wanting a run. */
export async function queueCmsTranslationBackfill(): Promise<CmsBackfillQueueSummary> {
  const summary: CmsBackfillQueueSummary = { sources: 0, queued: 0 };
  for await (const doc of CmsContent.find(CMS_ORIGINAL_FILTER).cursor()) {
    summary.sources += 1;
    let results;
    try {
      results = await syncCmsTranslations(doc, { translate: false, reloadSource: true });
    } catch (err) {
      console.error(`[cmsBackfill] sync failed for ${String(doc._id)}:`, err);
      continue;
    }
    if (!results.some((result) => result.status === "pending")) continue;
    await CmsContent.updateOne(
      { _id: doc._id },
      { $set: { "translationRun.requested": true, "translationRun.requestedAt": new Date() } },
      NO_TIMESTAMPS
    );
    summary.queued += 1;
  }
  return summary;
}

export interface CmsBackfillDrainSummary {
  processed: number;
  remaining: number;
}

/**
 * Processes requested originals one at a time until none is left or the
 * budget is spent. Originals another worker holds are skipped (that worker
 * re-checks the request when it finishes).
 */
export async function processQueuedCmsTranslations(
  options: { budgetMs?: number } = {}
): Promise<CmsBackfillDrainSummary> {
  const deadline = Date.now() + (options.budgetMs ?? TRANSLATION_INVOCATION_BUDGET_MS);
  const attempted = new Set<string>();
  let processed = 0;
  while (isTranslatorConfigured() && Date.now() < deadline) {
    const now = new Date();
    const next = (await CmsContent.findOne({
      "translationRun.requested": true,
      _id: { $nin: Array.from(attempted) },
      $or: [{ "translationRun.leaseUntil": null }, { "translationRun.leaseUntil": { $lte: now } }],
    })
      .sort({ "translationRun.requestedAt": 1 })
      .select("_id")
      .lean()) as { _id: unknown } | null;
    if (!next) break;
    attempted.add(String(next._id));
    await processCmsTranslationQueue(String(next._id), {
      budgetMs: Math.max(0, deadline - Date.now()),
      maxRuns: 1,
    });
    processed += 1;
  }
  const remaining = await CmsContent.countDocuments({ "translationRun.requested": true });
  return { processed, remaining };
}

/** A language an original has no current translation in. */
interface CmsTranslationGap {
  sourceId: string;
  title: string;
  locale: string;
  /** `queued`: a run is waiting or busy, so an earlier failure no longer counts. */
  state: "missing" | "failed" | "queued";
  code?: TranslationErrorCode;
  reason?: string;
}

const GAP_SOURCE_FIELDS = "type locale slug title translationRun translationResults";
const HASHED_FIELDS = "title body excerpt coverImageAlt seo";

/**
 * Every missing or failed translation, by the rules of the per-document status
 * (./translationStatus.ts) but with a few queries for the whole site. Outdated
 * text whose last run did not fail is not listed: knowing that takes the full
 * text of every document.
 */
async function loadCmsTranslationGaps(): Promise<{ sources: number; gaps: CmsTranslationGap[] }> {
  const now = Date.now();
  const sources = (await CmsContent.find(CMS_ORIGINAL_FILTER).select(GAP_SOURCE_FIELDS).lean()) as Array<
    Record<string, any>
  >;
  const rows = (await CmsContent.find({
    $or: [{ translatedFrom: { $in: sources.map((doc) => doc._id) } }, { slug: { $in: sources.map((doc) => doc.slug) } }],
  })
    .select("type locale slug autoTranslated translatedFrom sourceHash")
    .lean()) as Array<Record<string, any>>;

  const linked = new Map<string, Record<string, any>>();
  const bySlug = new Map<string, Record<string, any>>();
  for (const row of rows) {
    if (row.translatedFrom) linked.set(`${row.type}|${row.locale}|${String(row.translatedFrom)}`, row);
    bySlug.set(`${row.type}|${row.locale}|${row.slug}`, row);
  }
  const owners = (await CmsContent.find({ _id: { $in: rows.flatMap((row) => row.translatedFrom ?? []) } })
    .select("_id")
    .lean()) as Array<{ _id: unknown }>;
  const existing = new Set(owners.map((doc) => String(doc._id)));

  const gaps: CmsTranslationGap[] = [];
  /** Failures next to an existing machine translation: only real while its text is outdated. */
  const unconfirmed: Array<{ gap: CmsTranslationGap; sourceHash?: string }> = [];
  for (const source of sources) {
    const sourceId = String(source._id);
    const run = (source.translationRun ?? {}) as Record<string, any>;
    const leased = Boolean(run.leaseUntil && new Date(run.leaseUntil).getTime() > now);
    const inFlight = run.requested === true || leased;
    // The worker died: the results still stored are those of the run before.
    const interrupted = Boolean(run.runId) && !inFlight;

    for (const locale of targetLocalesFor(source.locale)) {
      const own = linked.get(`${source.type}|${locale}|${sourceId}`);
      const sameSlug = bySlug.get(`${source.type}|${locale}|${source.slug}`);
      // A manual translation, or someone else's document on that address: nothing to do here.
      if (own && own.autoTranslated !== true) continue;
      const orphan =
        sameSlug?.autoTranslated === true && !(sameSlug.translatedFrom && existing.has(String(sameSlug.translatedFrom)));
      if (!own && sameSlug && !orphan) continue;

      const last = (source.translationResults as Array<Record<string, any>> | undefined)?.find(
        (result) => result.locale === locale && result.status === "failed"
      );
      const code = (interrupted ? "interrupted" : last?.errorCode ?? (last ? "internal" : undefined)) as
        | TranslationErrorCode
        | undefined;
      const gap: CmsTranslationGap = {
        sourceId,
        title: String(source.title || source.slug || ""),
        locale,
        state: inFlight ? "queued" : code ? "failed" : "missing",
        ...(code
          ? { code, reason: (!interrupted && last?.error) || translationErrorMessage(code) }
          : {}),
      };
      if (!own) gaps.push(gap);
      else if (gap.state === "failed") unconfirmed.push({ gap, sourceHash: own.sourceHash });
    }
  }

  if (unconfirmed.length) {
    const texts = (await CmsContent.find({ _id: { $in: unconfirmed.map(({ gap }) => gap.sourceId) } })
      .select(HASHED_FIELDS)
      .lean()) as Array<Record<string, any>>;
    const hashes = new Map(texts.map((doc) => [String(doc._id), computeSourceHash(doc)]));
    for (const { gap, sourceHash } of unconfirmed) {
      if (hashes.get(gap.sourceId) !== sourceHash) gaps.push(gap);
    }
  }
  return { sources: sources.length, gaps };
}

const itemCount = (gaps: CmsTranslationGap[]) => new Set(gaps.map((gap) => gap.sourceId)).size;

function groupFailures(gaps: CmsTranslationGap[]): TranslationFailureGroup[] {
  const groups = new Map<string, TranslationFailureGroup>();
  for (const gap of gaps) {
    const code = gap.code ?? "internal";
    const reason = gap.reason ?? translationErrorMessage(code);
    const key = `${code}|${reason}`;
    const group = groups.get(key) ?? { code, reason, count: 0, examples: [] };
    group.count += 1;
    if (group.examples.length < MAX_FAILURE_EXAMPLES) {
      group.examples.push({ id: gap.sourceId, label: gap.title, locale: gap.locale });
    }
    groups.set(key, group);
  }
  return Array.from(groups.values()).sort((a, b) => b.count - a.count);
}

/**
 * Requests a run for the originals with a missing, or with a failed,
 * translation. A run always covers every language of its original, so an item
 * with one missing and one failed language gets both.
 */
export async function queueCmsTranslationGaps(state: "missing" | "failed"): Promise<number> {
  const { gaps } = await loadCmsTranslationGaps();
  const ids = Array.from(new Set(gaps.filter((gap) => gap.state === state).map((gap) => gap.sourceId)));
  if (ids.length === 0) return 0;
  await CmsContent.updateMany(
    { _id: { $in: ids } },
    { $set: { "translationRun.requested": true, "translationRun.requestedAt": new Date() } },
    NO_TIMESTAMPS
  );
  return ids.length;
}

export interface CmsTranslationOverview {
  /** False when AZURE_TRANSLATOR_KEY is not set on the API: nothing is translated. */
  enabled: boolean;
  sources: number;
  /** Originals with no translation in at least one language, other than by a failure. */
  missing: number;
  /** Originals whose last run failed for at least one language. */
  failed: number;
  /** Why, one count per item and language. */
  failures: TranslationFailureGroup[];
  queued: number;
  running: number;
}

/** Site-wide translation coverage of the CMS, for the admin overview card. */
export async function loadCmsTranslationOverview(): Promise<CmsTranslationOverview> {
  const [{ sources, gaps }, queued, running] = await Promise.all([
    loadCmsTranslationGaps(),
    CmsContent.countDocuments({ "translationRun.requested": true }),
    CmsContent.countDocuments({ "translationRun.leaseUntil": { $gt: new Date() } }),
  ]);
  const failed = gaps.filter((gap) => gap.state === "failed");
  return {
    enabled: isTranslatorConfigured(),
    sources,
    missing: itemCount(gaps.filter((gap) => gap.state !== "failed")),
    failed: itemCount(failed),
    failures: groupFailures(failed),
    queued,
    running,
  };
}
