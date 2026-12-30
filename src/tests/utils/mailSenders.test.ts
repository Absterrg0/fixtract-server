import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mailCategory, mailEnvelope, mailSender, mailSenderVariable } from '../../utils/mailSenders';

describe('mail senders', () => {
  beforeEach(() => {
    vi.stubEnv('FROM_EMAIL', 'info@example.test');
    vi.stubEnv('SUPPORT_FROM_EMAIL', 'support@example.test');
    vi.stubEnv('NEWS_FROM_EMAIL', 'news@example.test');
    vi.stubEnv('ADMIN_FROM_EMAIL', 'admin@example.test');
    vi.stubEnv('ADMIN_NOTIFICATIONS_EMAIL', 'admin@example.test');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['otp', 'general'],
    ['password_reset', 'general'],
    ['payment_confirmed', 'general'],
    ['quotation_received', 'general'],
    ['customer_refund_processed', 'general'],
    ['support_ticket_reply', 'support'],
    ['user_unread_support_chat', 'support'],
    ['dispute_resolved', 'support'],
    ['customer_dispute_started', 'support'],
    ['warranty_opened', 'support'],
    ['refund_denied', 'support'],
    ['professional_suspension', 'support'],
    ['admin_unread_support_chat', 'admin'],
    ['dispute_sla_breached', 'admin'],
    ['kpi_report_ready', 'admin'],
  ])('sends %s as %s mail', (template, category) => {
    expect(mailCategory(template, 'customer@example.test')).toBe(category);
  });

  it('sends the admin copy of a shared template from the admin address', () => {
    expect(mailEnvelope('dispute_raised', 'Admin@Example.test').sender.email).toBe('admin@example.test');
    expect(mailEnvelope('dispute_raised', 'pro@example.test').sender.email).toBe('support@example.test');
  });

  it('sets the display name and sends replies to the same address', () => {
    expect(mailEnvelope('support_ticket_reply')).toEqual({
      sender: { email: 'support@example.test', name: 'Fixtract Support' },
      replyTo: { email: 'support@example.test', name: 'Fixtract Support' },
    });
    expect(mailSender('general')).toEqual({ email: 'info@example.test', name: 'Fixtract' });
    expect(mailSender('news')).toEqual({ email: 'news@example.test', name: 'Fixtract News' });
  });

  it('falls back to FROM_EMAIL and refuses to send without it', () => {
    vi.stubEnv('SUPPORT_FROM_EMAIL', '');
    expect(mailSender('support')).toEqual({ email: 'info@example.test', name: 'Fixtract' });
    expect(mailSenderVariable('support')).toBe('FROM_EMAIL');
    vi.stubEnv('FROM_EMAIL', '');
    expect(() => mailSender('support')).toThrow(/FROM_EMAIL/);
  });
});
