import { z } from 'zod';

/**
 * One changed claim. Large values (e.g. images) carry only the path.
 */
export type ClaimChange = z.infer<typeof ClaimChangeSchema>;
export const ClaimChangeSchema = z.object({
	path: z.array(z.union([z.string(), z.number(), z.null()])),
	before: z.json().optional(),
	after: z.json().optional(),
});
