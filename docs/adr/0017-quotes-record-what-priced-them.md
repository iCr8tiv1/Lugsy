# 0017. Quotes record what priced them

- Status: accepted
- Date: 2026-12-11

## Context
A customer, a dispatcher or a dispute months later must be able to see why a quote came to its total.
Prices change. Engine code changes. A quote must not.

## Decision
- **Price lists are versioned data** (`catalog.rule_versions`). Saving creates a numbered draft;
  publishing freezes it (a database trigger refuses any change to its rules) and retires the previous
  version. Exactly one version per organization is published. Numbers are assigned under a
  per-organization lock, so concurrent saves never collide.
- **A quote stores its result, not a recipe.** Lines, totals, the price list version and the engine
  version are written when the quote is created. Reading a quote never re-prices it; publishing new
  prices never changes it.
- **Expiry is computed on read.** An open quote past `expires_at` reads as `expired` and cannot be
  accepted; no job has to flip it. Validity comes from the price list (`quoteValidDays`, default 14).
- **The tire's selling price is entered per quote** until supply integration supplies distributor cost
  and markup rules. The engine's input does not change when that arrives; only its caller does.
- **Modules stay in their lanes.** The quote module checks the customer and vehicle through
  `@lugsy/booking` and reads the published price list through `@lugsy/catalog`; it never reads their
  tables.

## Consequences
Every quote is explainable and reproducible from its stored version ids. Changing pricing logic means a
new engine version and a new regression set; old quotes keep pointing at the version that made them.

## Revisit when
Supply integration lands (distributor cost, markup rules), or quotes need several tire options side by side.
