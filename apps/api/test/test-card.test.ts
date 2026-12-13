import { describe, expect, it } from 'vitest';
import type { Tx } from '@lugsy/core';
import { completeTestCardForBooking } from '../src/online-booking/flow';

describe('the staging test card', () => {
  const tx = { query: () => Promise.reject(new Error('should not reach the database')) } as unknown as Tx;
  it('does not exist with a real payment provider', async () => {
    await expect(completeTestCardForBooking(tx, null, '0190a000-0000-7000-8000-000000000001', 'test_seti_x_secret_test', 0)).rejects.toMatchObject({ status: 404, code: 'booking.test_card_unavailable' });
  });
  it('refuses a secret that is not a test card secret without looking anything up', async () => {
    await expect(completeTestCardForBooking(tx, () => true, '0190a000-0000-7000-8000-000000000001', 'pi_live_secret_abc', 0)).rejects.toMatchObject({ status: 404, code: 'booking.not_found' });
  });
});
