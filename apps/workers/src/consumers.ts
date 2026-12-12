import type { Consumer } from './consumer';

/**
 * Every consumer the workers run. Modules export their consumers from src/public.ts and they are
 * listed here. None yet: the first arrive with notifications (customer and technician messages)
 * and webhooks. Until then the relay still drains the outbox; the event log keeps every event.
 */
export const consumers: readonly Consumer[] = [];
