# 0012. Stripe Connect for payments and partner payouts

- Status: accepted
- Date: 2026-12-11

## Decision
Customer charges and partner payouts run on Stripe Connect via the payments adapter. Card data never touches LUGSY.

## Consequences
Marketplace payouts and the lightest PCI scope from day one.

## Revisit when
Fees or coverage justify a second provider; add it behind the same adapter.
