import { z } from 'zod';

export const uploadQuerySchema = z.object({
  purpose: z.enum(['editor', 'avatar', 'logo']),
});

export type UploadQuery = z.infer<typeof uploadQuerySchema>;
