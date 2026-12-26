/**
 * How a booking started, as Mongo expressions for the statistics.
 *
 * A package paid at checkout gets an automatic quote (`quote.submittedAt`)
 * when it is created, so it must not count as an answered quote request. The
 * first status history entry records how the booking began.
 */
const firstStatusExpr = { $arrayElemAt: [{ $ifNull: ['$statusHistory.status', []] }, 0] };

/** Ordered and paid from a package price, without a quote request. */
export const DIRECT_CHECKOUT_EXPR = { $in: [firstStatusExpr, ['quote_accepted', 'payment_pending', 'booked']] };

/** The customer asked for a quote (not a checkout, not a quotation the professional started). */
export const QUOTE_REQUEST_EXPR = {
  $not: [{ $in: [firstStatusExpr, ['quote_accepted', 'payment_pending', 'booked', 'draft_quote']] }],
};

/** The professional sent a quotation for this booking. */
export const QUOTATION_SENT_EXPR = {
  $and: [
    { $not: [DIRECT_CHECKOUT_EXPR] },
    { $ne: ['$status', 'draft_quote'] },
    {
      $or: [
        { $gt: [{ $size: { $ifNull: ['$quoteVersions', []] } }, 0] },
        { $ne: [{ $ifNull: ['$quote.submittedAt', null] }, null] },
        { $gt: [{ $ifNull: ['$quote.amount', 0] }, 0] },
      ],
    },
  ],
};

/** Statuses of a booking the customer paid for and that was not cancelled or refunded. */
export const BOOKED_STATUSES = [
  'booked', 'rescheduling_requested', 'in_progress', 'professional_completed', 'completed', 'dispute',
];

/** Statuses after the customer accepted a quotation. */
export const ACCEPTED_STATUSES = ['quote_accepted', 'payment_pending', ...BOOKED_STATUSES];
