import { describe, expect, it } from 'vitest';
import type { Stripe } from '@stripe/stripe-js';
import { hasCardForm, mountCardForm, type CardFormSetup } from '../src/browser';

/* The browser card form, against a stand-in for the provider's script: what it loads, mounts and reports. */

const setup: CardFormSetup = { provider: 'stripe', clientSecret: 'seti_123_secret_abc', publicKey: 'pk_test_abc', account: 'acct_123' };

function fakeStripe(result: { error?: { message?: string }; setupIntent?: { status: string }; paymentIntent?: { status: string } }) {
  const calls: Record<string, unknown[]> = { load: [], elements: [], create: [], mount: [], confirm: [], pay: [] };
  const handlers: Record<string, (e: unknown) => void> = {};
  const form = {
    on: (event: string, fn: (e: unknown) => void) => ((handlers[event] = fn), form),
    mount: (el: unknown) => calls.mount!.push(el),
    destroy: () => calls.mount!.push('destroyed'),
  };
  const elements = { create: (...a: unknown[]) => (calls.create!.push(a), form) };
  const stripe = {
    elements: (o: unknown) => (calls.elements!.push(o), elements),
    confirmSetup: async (o: unknown) => (calls.confirm!.push(o), result),
    confirmPayment: async (o: unknown) => (calls.pay!.push(o), result),
  } as unknown as Stripe;
  const load = async (key: string, options?: unknown) => (calls.load!.push([key, options]), stripe);
  return { calls, handlers, load };
}

describe('the card form', () => {
  it('exists only for a provider with a form and a key', () => {
    expect(hasCardForm(setup)).toBe(true);
    expect(hasCardForm({ provider: 'test', publicKey: null })).toBe(false);
    expect(hasCardForm({ provider: 'stripe', publicKey: null })).toBe(false);
  });

  it('loads on the organization’s own account and mounts the provider’s form with the setup', async () => {
    const f = fakeStripe({ setupIntent: { status: 'succeeded' } });
    const el = { id: 'card' } as unknown as HTMLElement;
    const form = await mountCardForm(el, setup, { primaryColor: '#0750c6' }, f.load);
    expect(f.calls.load).toEqual([['pk_test_abc', { stripeAccount: 'acct_123' }]]);
    expect(f.calls.elements).toEqual([{ clientSecret: 'seti_123_secret_abc', appearance: { theme: 'stripe', variables: { colorPrimary: '#0750c6' } } }]);
    expect(f.calls.mount).toEqual([el]);

    const states: unknown[] = [];
    form.onChange((s) => states.push(s));
    f.handlers.ready?.({});
    f.handlers.change?.({ complete: true });
    expect(states).toEqual([{ ready: false, complete: false }, { ready: true, complete: false }, { ready: true, complete: true }]);

    expect(await form.submit()).toEqual({ ok: true, pending: false });
    expect(f.calls.confirm).toEqual([expect.objectContaining({ redirect: 'if_required' })]);
    form.destroy();
    expect(f.calls.mount).toContain('destroyed');
  });

  it('passes the provider’s message on a declined card, and reports a card still being checked', async () => {
    const declined = fakeStripe({ error: { message: 'Your card was declined.' } });
    expect(await (await mountCardForm({} as HTMLElement, setup, {}, declined.load)).submit()).toEqual({ ok: false, message: 'Your card was declined.' });
    const checking = fakeStripe({ setupIntent: { status: 'processing' } });
    expect(await (await mountCardForm({} as HTMLElement, setup, {}, checking.load)).submit()).toEqual({ ok: true, pending: true });
    const notSaved = fakeStripe({ setupIntent: { status: 'requires_payment_method' } });
    expect(await (await mountCardForm({} as HTMLElement, setup, {}, notSaved.load)).submit()).toMatchObject({ ok: false });
  });

  it('refuses to mount for the test provider, and says so when the provider’s script cannot load', async () => {
    await expect(mountCardForm({} as HTMLElement, { ...setup, provider: 'test' })).rejects.toThrow(/No card form/);
    await expect(mountCardForm({} as HTMLElement, setup, {}, async () => null)).rejects.toThrow(/could not load/);
  });

  it('takes a payment on site with the same form: the payment is confirmed, never a card saved', async () => {
    const pay: CardFormSetup = { ...setup, clientSecret: 'pi_9_secret_x', purpose: 'pay' };
    const paid = fakeStripe({ paymentIntent: { status: 'succeeded' } });
    expect(await (await mountCardForm({} as HTMLElement, pay, {}, paid.load)).submit()).toEqual({ ok: true, pending: false });
    expect([paid.calls.pay, paid.calls.confirm]).toEqual([[expect.objectContaining({ redirect: 'if_required' })], []]);
    expect(paid.calls.elements).toEqual([expect.objectContaining({ clientSecret: 'pi_9_secret_x' })]);
    const checking = fakeStripe({ paymentIntent: { status: 'processing' } });
    expect(await (await mountCardForm({} as HTMLElement, pay, {}, checking.load)).submit()).toEqual({ ok: true, pending: true });
    const declined = fakeStripe({ error: { message: 'Your card has insufficient funds.' } });
    expect(await (await mountCardForm({} as HTMLElement, pay, {}, declined.load)).submit()).toEqual({ ok: false, message: 'Your card has insufficient funds.' });
    const stuck = fakeStripe({ paymentIntent: { status: 'requires_payment_method' } });
    expect(await (await mountCardForm({} as HTMLElement, pay, {}, stuck.load)).submit()).toMatchObject({ ok: false });
  });
});
