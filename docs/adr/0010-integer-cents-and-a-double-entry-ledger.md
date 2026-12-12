# 0010. Integer cents and a double-entry ledger

- Status: accepted
- Date: 2026-12-11

## Decision
Money is integer minor units with an ISO currency. Every money movement posts a balanced ledger transaction, checked at commit.

## Consequences
No rounding errors; every dollar is traceable for payouts, refunds and audits.

## Revisit when
Multi-currency settlement needs FX accounts; add accounts, keep the model.
