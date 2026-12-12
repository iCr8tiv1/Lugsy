/**
 * Public interface of the quote module: priced quotes for customers.
 */
export { createQuote, getQuote, listQuotes, decideQuote, type CreateQuoteResult, type DecisionResult } from './app/quotes';
export { describeLine } from './domain/describe';
export { previewPrice, type PricePreview } from './app/price-preview';
