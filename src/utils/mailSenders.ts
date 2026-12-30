/**
 * Which address and display name an outgoing email uses. Replies go to the
 * same address. Every address must be verified in Brevo (a verified domain
 * covers all of them); an unset optional one falls back to FROM_EMAIL.
 */
export type MailCategory = 'general' | 'support' | 'admin' | 'news';

export interface MailSender {
  email: string;
  name: string;
}

const env = (name: string): string => process.env[name]?.trim() || '';

const OPTIONAL_SENDERS: Record<Exclude<MailCategory, 'general'>, { variable: string; name: string }> = {
  support: { variable: 'SUPPORT_FROM_EMAIL', name: 'Fixtract Support' },
  admin: { variable: 'ADMIN_FROM_EMAIL', name: 'Fixtract' },
  news: { variable: 'NEWS_FROM_EMAIL', name: 'Fixtract News' },
};

/** Internal mail: only ever sent to the admin team. */
const ADMIN_TEMPLATE = /^(admin_|kpi_report_|payout_reversal_failed|dispute_sla_breached)/;
/** Support conversations, complaints (warranty, refused refunds) and disputes. */
const SUPPORT_TEMPLATE = /^support_|unread_support_chat|dispute|warranty|refund_escalated|refund_denied|suspension/;

/** Server variable that supplies the address of a category. */
export const mailSenderVariable = (category: MailCategory): string =>
  category !== 'general' && env(OPTIONAL_SENDERS[category].variable)
    ? OPTIONAL_SENDERS[category].variable
    : 'FROM_EMAIL';

export const mailSender = (category: MailCategory): MailSender => {
  const variable = mailSenderVariable(category);
  const email = env(variable);
  if (!email) throw new Error('FROM_EMAIL is not configured on the server');
  return {
    email,
    name: category !== 'general' && variable !== 'FROM_EMAIL' ? OPTIONAL_SENDERS[category].name : 'Fixtract',
  };
};

export const mailCategory = (template: string, to?: string): MailCategory => {
  // Some templates (dispute raised, warranty opened) have an admin copy.
  const adminRecipient = env('ADMIN_NOTIFICATIONS_EMAIL').toLowerCase();
  if (ADMIN_TEMPLATE.test(template) || (adminRecipient && to?.trim().toLowerCase() === adminRecipient)) return 'admin';
  return SUPPORT_TEMPLATE.test(template) ? 'support' : 'general';
};

/** Sender and reply-to fields of a transactional email. */
export const mailEnvelope = (template: string, to?: string): { sender: MailSender; replyTo: MailSender } => {
  const sender = mailSender(mailCategory(template, to));
  return { sender, replyTo: { ...sender } };
};
