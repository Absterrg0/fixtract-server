import Booking from "../models/booking";
import { notify } from "./notifications/notify";

/**
 * Renovation RFQ (Notion "Renovation RFQ" 1c): when an accepted intake
 * meeting starts, the professional gets the "quotation request" to accept or
 * reject like a normal RFQ. Accepting is gated on the start time itself
 * (renovationPlanning.intakeQuotationBlock), so a late sweep only delays the
 * notification. Each booking is claimed once via quotationRequestedAt.
 */
export const runRenovationIntakeStartSweep = async (now = new Date()) => {
  const due = {
    status: "rfq",
    "intakeSchedule.status": "accepted",
    "intakeSchedule.startDate": { $lte: now },
    "intakeSchedule.quotationRequestedAt": { $exists: false },
  };
  const bookings = await Booking.find(due)
    .select("_id customer professional")
    .populate("customer", "name")
    .limit(200);
  let notified = 0;
  const errors: string[] = [];
  for (const booking of bookings as any[]) {
    try {
      const claimed = await Booking.findOneAndUpdate(
        { ...due, _id: booking._id },
        { $set: { "intakeSchedule.quotationRequestedAt": now } },
      );
      if (!claimed) continue;
      const customerId = booking.customer?._id ? String(booking.customer._id) : undefined;
      await notify({
        userId: String(booking.professional),
        subjectUserId: customerId,
        eventKey: "professional.renovation_quotation_request",
        entityType: "booking",
        entityId: String(booking._id),
        context: {
          bookingId: String(booking._id),
          customerName: booking.customer?.name ? String(booking.customer.name) : undefined,
        },
      });
      notified += 1;
    } catch (error) {
      errors.push(`intakeStart ${String(booking._id)}: ${(error as Error)?.message || error}`);
    }
  }
  return { checked: bookings.length, notified, errors };
};
