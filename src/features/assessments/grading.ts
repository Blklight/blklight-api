import type { ExerciseLevel } from '../tutorial-exercises/tutorial-exercises.schema';
import type { GradedAnswer } from './assessments.schema';

/** With fewer, a single answer would move the grade too much. */
export const MIN_QUESTIONS = 5;
export const RETRY_DAYS = 7;

const WEIGHT: Record<ExerciseLevel, number> = { beginner: 1, intermediate: 2, advanced: 3 };

/** The share of the points got, harder questions being worth more. Rounded down: 100 is only for no mistakes. */
export function percentOf(answers: Pick<GradedAnswer, 'level' | 'isCorrect'>[]): number {
  const points = (list: typeof answers) => list.reduce((sum, a) => sum + WEIGHT[a.level], 0);
  const total = points(answers);
  return total === 0 ? 0 : Math.floor((points(answers.filter((a) => a.isCorrect)) * 100) / total);
}

/** When someone may try again; null when they already can. */
export function retryAt(lastSubmittedAt: string | undefined, now = new Date()): Date | null {
  if (!lastSubmittedAt) return null;
  const at = new Date(Date.parse(lastSubmittedAt) + RETRY_DAYS * 24 * 60 * 60 * 1000);
  return at > now ? at : null;
}
