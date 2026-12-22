import { afterEach, expect, it, vi } from 'vitest';
import Booking from '../../models/booking';
import { runCompletionAutoAccept } from '../../utils/notifications/runCompletionAutoAccept';

afterEach(() => { vi.restoreAllMocks(); });

// No stored refund: this booking is only counted, never finalized.
const booking = { _id: 'b1', status: 'completed', payment: {} };

it('starts no booking once the time is used up, and handles all of them without a limit', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(Booking, 'find').mockReturnValue({ select: () => ({ limit: async () => [booking, booking] }) } as any);
  expect(await runCompletionAutoAccept({ timeBudgetMs: 0 })).toMatchObject({ skipped: 0, autoAccepted: 0 });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(await runCompletionAutoAccept()).toMatchObject({ skipped: 2 });
});
