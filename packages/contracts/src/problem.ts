import { z } from 'zod';

/** Every API error uses RFC 9457 problem details with a stable LUGSY error code. */
export const ProblemDetails = z.object({
  type: z.string().url(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  code: z.string().regex(/^[a-z]+(\.[a-z_]+)+$/), // e.g. job.transition_not_allowed
  detail: z.string().optional(),
  instance: z.string().optional(),
  correlationId: z.string().uuid().optional(),
  /** Records the error is about, e.g. the existing customer a new one may duplicate. */
  related: z.array(z.object({ type: z.string(), id: z.string().uuid() })).optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const problem = (p: Omit<ProblemDetails, 'type'> & { type?: string }): ProblemDetails =>
  ProblemDetails.parse({ type: `https://docs.lugsy.com/errors/${p.code}`, ...p });
