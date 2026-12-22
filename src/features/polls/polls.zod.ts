import { z } from 'zod';

export const MAX_POLL_OPTIONS = 8;

export const votePollSchema = z.object({
  optionIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_POLL_OPTIONS),
}).strict();
