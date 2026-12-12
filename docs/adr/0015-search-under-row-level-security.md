# 0015. Search under row-level security uses a terms table and prefix ranges

- Status: accepted
- Date: 2026-12-11

## Context
Row-level security only lets Postgres use an index for comparisons marked leakproof: equality and
prefix ranges (`~>=~`, `~<~`), not `LIKE '%…%'`, trigram similarity or full-text matching. A trigram
index on customer names therefore went unused: a search read every customer of the company and
filtered them. That is fine for a solo shop and too slow for an enterprise with millions of customers.

## Decision
Searchable records keep their search words in a per-module terms table
(`booking.customer_search_terms`: org_id, record id, term) with a btree index on
`(org_id, term text_pattern_ops)`. A database trigger keeps terms in step with the record, so
application code never writes them. A search is one prefix-range lookup per typed word, intersected.
Search is type-ahead: each typed word must start a stored word. Contains-in-the-middle matching is not
offered. A database test asserts the plan uses the index as `lugsy_app`.

## Consequences
Search cost depends on the number of matches, not the size of the company. Writes cost a few extra
index rows. Future searchable records (jobs, vans, parts) follow the same pattern.

## Revisit when
Fuzzy matching (typos) is needed at scale; then add a search engine fed by events, outside Postgres.
