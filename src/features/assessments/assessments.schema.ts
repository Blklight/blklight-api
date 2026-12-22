import { boolean, index, jsonb, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { documents } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';
import type { ExerciseLevel } from '../tutorial-exercises/tutorial-exercises.schema';

/** A copy of what was asked and answered, so the author's later edits never touch a grade already given. */
export interface GradedAnswer {
  question: string;
  topic: string | null;
  level: ExerciseLevel;
  /** The option picked; null when left blank. */
  answer: string | null;
  isCorrect: boolean;
  /** The author's explanation of the option picked, never of the right one. */
  explanation: string | null;
}

export interface Attempt {
  submittedAt: string;
  title: string;
  percent: number;
  answers: GradedAnswer[];
}

/** One row per person and graded tutorial, with every attempt in order. */
export const assessmentResults = pgTable('assessment_results', {
  id: text('id').primaryKey(),
  documentId: text('document_id').notNull().references(() => documents.id),
  profileId: text('profile_id').notNull().references(() => profiles.id),
  attempts: jsonb('attempts').$type<Attempt[]>().notNull().default([]),
  isPublic: boolean('is_public').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  profileDocumentUnique: unique().on(table.profileId, table.documentId),
  documentIdx: index('assessment_results_document_id_idx').on(table.documentId),
}));
