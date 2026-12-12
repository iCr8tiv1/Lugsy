import { endpoints } from '@lugsy/contracts';
import { createQuote, decideQuote, getQuote, listQuotes, type DecisionResult } from '@lugsy/quote';
import { ApiError } from '../errors';
import type { createRouter } from '../router';

const quoteNotFound = () => new ApiError(404, 'quote.not_found', 'Quote not found');

function decided(r: DecisionResult) {
  if (r.ok) return r.quote;
  if (r.reason === 'not_found') throw quoteNotFound();
  if (r.reason === 'not_open') {
    throw new ApiError(409, `quote.${r.status}`, `This quote is ${r.status}`, r.status === 'expired' ? 'Price it again to get a current quote.' : undefined);
  }
  throw new ApiError(409, 'quote.version_conflict', 'Someone else changed this quote', `Current version is ${r.currentVersion}. Reload and try again.`);
}

/** Quotes: priced with the published price list, then accepted or voided. */
export function quoteRoutes(route: ReturnType<typeof createRouter>): void {
  route(endpoints.createQuote, async ({ body }, ctx) => {
    const r = await createQuote(ctx.org().tx, body);
    if (r.ok) return r.quote;
    switch (r.reason) {
      case 'no_published_price_list':
        throw new ApiError(409, 'pricing.no_published_price_list', 'Publish a price list before quoting', 'Service Studio → publish a draft.');
      case 'customer_not_found':
        throw new ApiError(404, 'customer.not_found', 'Customer not found');
      case 'vehicle_not_found':
        throw new ApiError(404, 'vehicle.not_found', 'That vehicle is not one of this customer’s current vehicles');
      case 'tire_not_found':
        throw new ApiError(404, 'tire.not_found', 'Tire not found in the catalog');
    }
  });

  route(endpoints.getQuote, async ({ params }, ctx) => {
    const q = await getQuote(ctx.org().tx, params.quoteId);
    if (!q) throw quoteNotFound();
    return q;
  });

  route(endpoints.listQuotes, ({ query }, ctx) => listQuotes(ctx.org().tx, query));
  route(endpoints.acceptQuote, async ({ params, body }, ctx) => decided(await decideQuote(ctx.org().tx, params.quoteId, body.version, 'accepted')));
  route(endpoints.voidQuote, async ({ params, body }, ctx) => decided(await decideQuote(ctx.org().tx, params.quoteId, body.version, 'void')));
}
