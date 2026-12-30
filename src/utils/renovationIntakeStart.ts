import { waitUntil } from "@vercel/functions";
import Booking from "../models/booking";
import { notify } from "./notifications/notify";

const dueIntakes = (now: Date) => ({
  status: "rfq",
  "intakeSchedule.status": "accepted",
  "intakeSchedule.startDate": { $lte: now },
  "intakeSchedule.quotationRequestedAt": { $exists: false },
});

const findDueIntakes = (now: Date, professionalId?: string): Promise<any[]> =>
  Booking.find({ ...dueIntakes(now), ...(professionalId ? { professional: professionalId } : {}) })
    .select("_id customer professional intakeSchedule.startDate")
    .populate("customer", "name")
    .limit(200)
    .exec();

/** One key per booking and intake start: callers at the same time share one notification. */
const quotationRequest = (booking: any) => ({
  userId: String(booking.professional),
  subjectUserId: booking.customer?._id ? String(booking.customer._id) : undefined,
  eventKey: "professional.renovation_quotation_request",
  entityType: "booking" as const,
  entityId: String(booking._id),
  context: {
    bookingId: String(booking._id),
    customerName: booking.customer?.name ? String(booking.customer.name) : undefined,
  },
  idempotencyKey: `renovation-intake-start:${booking._id}:${booking.intakeSchedule.startDate.toISOString()}`,
});

/** Puts the request in the professional's bell. No email or push yet. */
const storeQuotationRequest = async (booking: any) => {
  const { notificationId, skipped } = await notify({ ...quotationRequest(booking), delivery: { sendEmail: false, sendPush: false } });
  if (!notificationId && !skipped) throw new Error("The notification was not stored");
};

/** A refused email or push is tried again by later checks for this long after the start; the bell entry stays. */
const DELIVERY_RETRY_MS = 60 * 60 * 1000;

/**
 * Emails and pushes a stored request, then marks the booking. The notification
 * keeps what was already sent, so callers at the same time and later tries
 * never send the same email twice.
 */
const deliverQuotationRequest = async (booking: any, now: Date): Promise<boolean> => {
  let failure: unknown;
  try {
    const { emailOutcome } = await notify({ ...quotationRequest(booking), delivery: { strict: true } });
    if (emailOutcome === "in_progress") return false; // Another caller is sending it, and marks the booking.
    if (emailOutcome === "failed") throw new Error("The email was refused"); // notify() does not throw this once the push is out.
  } catch (error) {
    if (now.getTime() - booking.intakeSchedule.startDate.getTime() < DELIVERY_RETRY_MS) throw error;
    failure = error;
  }
  const marked = await Booking.updateOne(
    { ...dueIntakes(now), _id: booking._id },
    { $set: { "intakeSchedule.quotationRequestedAt": now } },
  );
  if (failure) throw failure;
  return marked.modifiedCount === 1;
};

/**
 * Renovation RFQ (Notion "Renovation RFQ" 1c): when an accepted intake
 * meeting starts, the professional gets the "quotation request" to accept or
 * reject like a normal RFQ. Accepting is gated on the start time itself
 * (renovationPlanning.intakeQuotationBlock), so a late sweep only delays the
 * notification. The booking is marked (quotationRequestedAt) only after the
 * notification went out, so the next sweep repeats one that failed.
 */
export const runRenovationIntakeStartSweep = async (now = new Date()) => {
  const bookings = await findDueIntakes(now);
  let notified = 0;
  const errors: string[] = [];
  for (const booking of bookings) {
    try {
      // Earlier emails in this loop take time: the request may be answered or sent by now.
      if (!(await Booking.exists({ ...dueIntakes(now), _id: booking._id }))) continue;
      await storeQuotationRequest(booking);
      if (await deliverQuotationRequest(booking, now)) notified += 1;
    } catch (error) {
      errors.push(`intakeStart ${String(booking._id)}: ${(error as Error)?.message || error}`);
    }
  }
  return { checked: bookings.length, notified, errors };
};

/** How often one server instance checks for started intakes while it serves requests. */
export const REQUEST_SWEEP_INTERVAL_MS = 60 * 1000;
let lastRequestSweepAt = 0;
let requestSweep: Promise<unknown> | null = null;

/**
 * The backend runs on Vercel serverless: no timer survives between requests,
 * and Vercel's own cron runs once a day. So any API request also checks, at
 * most once a minute per instance, for accepted intakes that have started,
 * and sends their quotation request; the caller keeps the function alive
 * until it finishes (waitUntil) without delaying its response. A GitHub
 * schedule (.github/workflows/renovation-intakes.yml) sends a request every
 * 5 minutes, for when nobody is on the site. The daily cron and the 5-minute
 * timer of a long-running server stay as backstops.
 * Off in tests unless `enabled` is passed.
 */
export const sweepIntakeStartsOnRequest = (
  { now = Date.now(), enabled = !process.env.VITEST && process.env.NODE_ENV !== "test" }: { now?: number; enabled?: boolean } = {},
): Promise<unknown> | null => {
  if (!enabled || requestSweep || now - lastRequestSweepAt < REQUEST_SWEEP_INTERVAL_MS) return null;
  lastRequestSweepAt = now;
  requestSweep = runRenovationIntakeStartSweep(new Date(now))
    .then((result) => {
      if (result.errors.length) console.error("Renovation intake start sweep errors:", result.errors);
    })
    .catch((error) => console.error("Renovation intake start sweep failed:", (error as Error)?.message || error))
    .finally(() => { requestSweep = null; });
  return requestSweep;
};

/**
 * The professional opens or refreshes the notification bell: the requests of
 * their started intakes are stored first, so the list they get has them. Email
 * and push follow after the response.
 */
export const storeStartedIntakesOf = async (professionalId: string): Promise<void> => {
  const failed = (error: unknown) => console.error("Renovation intake start failed:", (error as Error)?.message || error);
  try {
    const now = new Date();
    await Promise.all((await findDueIntakes(now, professionalId)).map(async (booking) => {
      await storeQuotationRequest(booking);
      waitUntil(deliverQuotationRequest(booking, now).catch(failed));
    }));
  } catch (error) {
    failed(error);
  }
};

/** Tests: forget the last request sweep. */
export const resetIntakeStartRequestSweep = () => {
  lastRequestSweepAt = 0;
  requestSweep = null;
};
