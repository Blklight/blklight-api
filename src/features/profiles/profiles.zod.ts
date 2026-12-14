import { z } from 'zod';
import { httpUrlSchema } from '../../utils/url';
import { usernameSchema } from '../../utils/username';

/** Networks offered under "Adicionar rede"; stored as a handle or a full URL. */
export const EXTRA_NETWORKS = [
  'youtube', 'twitch', 'tiktok',
  'gitlab', 'codepen', 'devto', 'stackoverflow',
  'dribbble', 'behance', 'figma',
  'medium', 'substack', 'mastodon', 'threads', 'discord',
] as const;

const socialLinksSchema = z.object({
  twitter: z.string().optional(),
  github: z.string().optional(),
  linkedin: z.string().optional(),
  instagram: z.string().optional(),
  bluesky: z.string().optional(),
  website: httpUrlSchema().optional(),
  ...Object.fromEntries(EXTRA_NETWORKS.map((key) => [key, z.string().max(200).optional()])),
}).optional().nullable();

const yearMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export const experienceSchema = z.object({
  title: z.string().trim().min(1).max(80),
  company: z.string().trim().min(1).max(80),
  location: z.string().trim().max(60).nullable().optional(),
  start: yearMonth,
  /** null while the job is current. */
  end: yearMonth.nullable(),
  description: z.string().trim().max(500).nullable().optional(),
}).refine((e) => e.end === null || e.end >= e.start, { message: 'end before start', path: ['end'] });

export type Experience = z.infer<typeof experienceSchema>;

export const updateProfileSchema = z.object({
  username: usernameSchema.optional(),
  displayName: z.string().max(50).nullable().optional(),
  bio: z.string().max(300).nullable().optional(),
  bioPrivate: z.string().max(150).nullable().optional(),
  avatarUrl: httpUrlSchema().nullable().optional(),
  coverUrl: httpUrlSchema().nullable().optional(),
  /** Same look the document covers use (focal point, zoom, filter, textures, print). */
  coverSettings: z.record(z.string(), z.unknown()).nullable().optional(),
  socialLinks: socialLinksSchema,
  experiences: z.array(experienceSchema).max(20).optional(),
  isPrivate: z.boolean().optional(),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
