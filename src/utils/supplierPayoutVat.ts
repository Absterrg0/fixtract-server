import Booking from '../models/booking';
import PlatformSettings from '../models/platformSettings';
import { resolveSupplierInvoiceVatDecision } from './vatManagement';

/**
 * Supplier (self-billing) VAT on the professional's payout (13B / 25a round 3b).
 *
 * The SUP invoice bills the platform the professional's price plus the
 * professional's VAT, but the transfer only carried the price: the self-bill
 * then always showed the VAT as still due ("Paid via Fixtract 247.49, amount
 * due 50.19" on a 297.68 self-bill). The professional is paid what the
 * self-bill states, so the transfer carries the supplier VAT at the same rate
 * the SUP invoice uses (0 under reverse charge).
 */

const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

const answersToRecord = (answers: unknown): Record<string, unknown> =>
  (Array.isArray(answers) ? answers : []).reduce(
    (acc: Record<string, unknown>, answer: { fieldName?: string; value?: unknown }) => {
      if (answer?.fieldName) acc[String(answer.fieldName)] = answer.value;
      return acc;
    },
    {},
  );

/** Same inputs the self-bill builders use (see invoiceArtifacts.hydrateSupplierVatDecision). */
export const supplierVatDecisionParams = (booking: any, settings: any) => ({
  serviceConfigurationId: booking?.project?.serviceConfigurationId || booking?.serviceConfigurationId,
  category: booking?.project?.category,
  service: booking?.project?.service,
  areaOfWork: booking?.project?.areaOfWork,
  supplierCountry: booking?.professional?.businessInfo?.country || booking?.professional?.location?.country,
  buyerCountry: settings?.companyAddress?.country,
  supplierVatNumber: booking?.professional?.businessInfo?.vatNumber || booking?.professional?.vatNumber,
  buyerVatNumber: settings?.companyVatNumber,
  buyerVatVerified: true,
  bookingCountry: booking?.vatDecision?.country || booking?.location?.country,
  propertyNature: booking?.vatDecision?.propertyNature,
  exemptFromBelgianReverseCharge: booking?.vatDecision?.exemptFromBelgianReverseCharge,
  answers: answersToRecord(booking?.vatDecision?.answers),
  professionalAnswers: answersToRecord(booking?.project?.vatProfessionalAnswers),
});

export type SupplierPayoutVatRate = { rate: number; reverseCharge: boolean };

/** The supplier VAT rate of a booking's self-bill, resolved like the invoice. */
export const resolveSupplierPayoutVatRate = async (bookingId: unknown): Promise<SupplierPayoutVatRate> => {
  const booking: any = await Booking.findById(bookingId)
    .select('vatDecision location serviceConfigurationId project professional')
    .populate('professional', 'businessInfo vatNumber location')
    .populate('project', 'category service areaOfWork serviceConfigurationId vatProfessionalAnswers')
    .lean();
  if (!booking) return { rate: 0, reverseCharge: false };
  const settings = await PlatformSettings.getCurrentConfig();
  const decision = await resolveSupplierInvoiceVatDecision(supplierVatDecisionParams(booking, settings));
  const reverseCharge = Boolean(decision?.reverseCharge);
  const rate = reverseCharge ? 0 : Math.max(0, Number(decision?.appliedRate) || 0);
  return { rate, reverseCharge };
};

/** VAT on a payout net, rounded like a self-bill line. */
export const supplierVatOn = (net: number, vat: SupplierPayoutVatRate): number =>
  vat.reverseCharge ? 0 : money((Math.max(0, Number(net) || 0) * vat.rate) / 100);
