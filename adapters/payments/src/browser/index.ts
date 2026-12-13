import type { Appearance, Stripe, StripeConstructorOptions } from '@stripe/stripe-js';

/*
 * The payment provider's own card form, for browser apps (ADR 0030). Apps ask for "the card form" and
 * never name the provider (rule 9). Card details go straight from the form to the provider: LUGSY's
 * pages and servers never see them. The provider's script loads only when a form is mounted.
 */

export interface CardFormSetup {
  provider: string;
  clientSecret: string;
  /** The provider's publishable key. */
  publicKey: string | null;
  /** The organization's account with the provider (cards are saved and paid there, not to LUGSY's account). */
  account: string | null;
  /**
   * What the form is for: 'save' keeps a card for later (the booking site), 'pay' takes the payment
   * now (the technician on site). Default 'save'.
   */
  purpose?: 'save' | 'pay';
}

export type CardFormResult = { ok: true; pending: boolean } | { ok: false; message: string };

export interface CardForm {
  /**
   * Saves the card the customer typed, or pays with it. Asks for any bank check (3-D Secure) in the
   * provider's own window. `pending` means the provider is still checking: the result comes later.
   */
  submit(): Promise<CardFormResult>;
  /** Fires once the form has drawn, and when it becomes complete or incomplete. */
  onChange(listener: (state: { ready: boolean; complete: boolean }) => void): void;
  destroy(): void;
}

export interface CardFormStyle {
  /** The page's main colour, font and corner radius, so the form looks like part of the page. */
  primaryColor?: string;
  fontFamily?: string;
  radius?: string;
}

/** Whether this provider has a card form here. The test provider has none: pages show their own test button. */
export const hasCardForm = (setup: Pick<CardFormSetup, 'provider' | 'publicKey'>): boolean => setup.provider === 'stripe' && Boolean(setup.publicKey);

type Loader = (key: string, options?: StripeConstructorOptions) => Promise<Stripe | null>;

/** Mounts the card form into `element`. Throws if the provider's script cannot load (offline, blocked). */
export async function mountCardForm(element: HTMLElement, setup: CardFormSetup, style: CardFormStyle = {}, load?: Loader): Promise<CardForm> {
  if (!hasCardForm(setup)) throw new Error(`No card form for provider ${setup.provider}`);
  const loader: Loader = load ?? (async (key, options) => (await import('@stripe/stripe-js/pure')).loadStripe(key, options));
  const stripe = await loader(setup.publicKey!, setup.account ? { stripeAccount: setup.account } : {});
  if (!stripe) throw new Error('The card form could not load');

  const appearance: Appearance = {
    theme: 'stripe',
    variables: {
      ...(style.primaryColor ? { colorPrimary: style.primaryColor } : {}),
      ...(style.fontFamily ? { fontFamily: style.fontFamily } : {}),
      ...(style.radius ? { borderRadius: style.radius } : {}),
    },
  };
  const elements = stripe.elements({ clientSecret: setup.clientSecret, appearance });
  // Cards only for now (the setup allows no redirect-based methods), with no wallet buttons to explain.
  const form = elements.create('payment', { layout: 'tabs', wallets: { applePay: 'never', googlePay: 'never' } });
  const listeners: Array<(s: { ready: boolean; complete: boolean }) => void> = [];
  let state = { ready: false, complete: false };
  const emit = (next: Partial<typeof state>) => {
    state = { ...state, ...next };
    for (const l of listeners) l(state);
  };
  form.on('ready', () => emit({ ready: true }));
  form.on('change', (e: { complete: boolean }) => emit({ complete: e.complete }));
  form.mount(element);

  return {
    onChange(listener) {
      listeners.push(listener);
      listener(state);
    },
    async submit() {
      if (setup.purpose === 'pay') {
        const { error, paymentIntent } = await stripe.confirmPayment({ elements, redirect: 'if_required' });
        if (error) return { ok: false, message: error.message ?? 'The card was not charged. Check the details and try again.' };
        if (paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'requires_capture') return { ok: true, pending: false };
        if (paymentIntent?.status === 'processing') return { ok: true, pending: true };
        return { ok: false, message: 'The card was not charged. Try again or use another card.' };
      }
      const { error, setupIntent } = await stripe.confirmSetup({ elements, redirect: 'if_required' });
      if (error) return { ok: false, message: error.message ?? 'The card could not be saved. Check the details and try again.' };
      if (setupIntent?.status === 'succeeded') return { ok: true, pending: false };
      if (setupIntent?.status === 'processing') return { ok: true, pending: true };
      return { ok: false, message: 'The card was not saved. Try again or use another card.' };
    },
    destroy() {
      form.destroy();
    },
  };
}
