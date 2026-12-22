import { and, arrayOverlaps, count, eq, isNull, or, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import { documents } from '../documents/documents.schema';
import { profiles } from '../profiles/profiles.schema';
import { users } from '../auth/auth.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { pollVotes } from './polls.schema';
import { MAX_POLL_OPTIONS } from './polls.zod';

const MAX_POLLS = 50;

interface Poll {
  id: string;
  optionIds: string[];
  multiple: boolean;
  closed: boolean;
}

export interface PollResult {
  pollId: string;
  closed: boolean;
  /** How many people voted, not how many options were picked. */
  totalVotes: number;
  /** The viewer's own options; empty when they have not voted. */
  myVote: string[];
  /** Votes by option id; null while the viewer may not see the result. */
  counts: Record<string, number> | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/**
 * The polls readers see in a document's content, which the API stores without validating.
 * Unfinished ones (no question, or fewer than two written options) are left out.
 */
export function pollsIn(content: unknown): Poll[] {
  const nodes = isRecord(content) && Array.isArray(content.content) ? content.content : [];
  const polls = new Map<string, Poll>();
  for (const node of nodes) {
    if (polls.size >= MAX_POLLS) break;
    if (!isRecord(node) || node.type !== 'poll' || !isRecord(node.attrs)) continue;
    const { id, question, options, multiple, closed } = node.attrs;
    if (!filled(id) || !filled(question) || !Array.isArray(options) || polls.has(id)) continue;
    const optionIds = [
      ...new Set(
        options.slice(0, MAX_POLL_OPTIONS).flatMap((o) => (isRecord(o) && filled(o.id) && filled(o.label) ? [o.id] : []))
      ),
    ];
    if (optionIds.length < 2) continue;
    polls.set(id, { id, optionIds, multiple: multiple === true, closed: closed === true });
  }
  return [...polls.values()];
}

/** The document as the viewer may read it; drafts and private authors stay hidden, as if they did not exist. */
async function readableDocument(documentId: string, viewerProfileId?: string) {
  const [doc] = await db
    .select({
      status: documents.status,
      content: documents.content,
      authorId: documents.authorId,
      authorIsPrivate: profiles.isPrivate,
    })
    .from(documents)
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(
      and(
        eq(documents.id, documentId),
        isNull(documents.deletedAt),
        isNull(profiles.deletedAt),
        isNull(users.deletedAt)
      )
    )
    .limit(1);
  const readable =
    doc &&
    (doc.authorId === viewerProfileId ||
      (doc.status === 'published' && (await canViewAuthor(doc.authorId, doc.authorIsPrivate, viewerProfileId))));
  if (!readable) throw new NotFoundError('Document not found');
  return doc;
}

async function resultsOf(
  documentId: string,
  polls: Poll[],
  seesAll: boolean,
  viewerProfileId?: string
): Promise<PollResult[]> {
  if (polls.length === 0) return [];
  // A vote only for options the author has since removed no longer counts.
  const standing = and(
    eq(pollVotes.documentId, documentId),
    or(...polls.map((p) => and(eq(pollVotes.pollId, p.id), arrayOverlaps(pollVotes.optionIds, p.optionIds))))
  );
  const optionId = sql<string>`unnest(${pollVotes.optionIds})`;
  const [totals, picked, mine] = await Promise.all([
    db.select({ pollId: pollVotes.pollId, total: count() }).from(pollVotes).where(standing).groupBy(pollVotes.pollId),
    db
      .select({ pollId: pollVotes.pollId, optionId: optionId.as('option_id'), votes: count() })
      .from(pollVotes)
      .where(standing)
      .groupBy(pollVotes.pollId, sql`option_id`),
    viewerProfileId
      ? db
          .select({ pollId: pollVotes.pollId, optionIds: pollVotes.optionIds })
          .from(pollVotes)
          .where(and(standing, eq(pollVotes.profileId, viewerProfileId)))
      : [],
  ]);

  return polls.map((poll) => {
    const chosen = mine.find((row) => row.pollId === poll.id)?.optionIds ?? [];
    const myVote = poll.optionIds.filter((id) => chosen.includes(id));
    const votesFor = (id: string) => picked.find((row) => row.pollId === poll.id && row.optionId === id)?.votes ?? 0;
    return {
      pollId: poll.id,
      closed: poll.closed,
      totalVotes: totals.find((row) => row.pollId === poll.id)?.total ?? 0,
      myVote,
      counts:
        seesAll || poll.closed || myVote.length > 0
          ? Object.fromEntries(poll.optionIds.map((id) => [id, votesFor(id)]))
          : null,
    };
  });
}

/**
 * The polls of a document with their results. Counts are only given to the author, to who voted, and once closed.
 * @param documentId - The document ID
 * @param viewerProfileId - The reader's profile, when signed in
 * @returns One result per finished poll, in the text's order
 * @throws NotFoundError if the document does not exist or is hidden from the viewer
 */
export async function getPolls(documentId: string, viewerProfileId?: string): Promise<PollResult[]> {
  const doc = await readableDocument(documentId, viewerProfileId);
  return resultsOf(documentId, pollsIn(doc.content), doc.authorId === viewerProfileId, viewerProfileId);
}

/**
 * Vote in a poll, or replace the vote already given.
 * @param profileId - Who votes
 * @param documentId - The document ID
 * @param pollId - The poll's id in the document's content
 * @param optionIds - The options picked
 * @returns The poll's result, now visible to the voter
 * @throws NotFoundError if the document is not published or hidden from the profile, or has no such poll
 * @throws ValidationError if the poll is closed or the options do not fit it
 */
export async function votePoll(
  profileId: string,
  documentId: string,
  pollId: string,
  optionIds: string[]
): Promise<PollResult> {
  const doc = await readableDocument(documentId, profileId);
  if (doc.status !== 'published') throw new NotFoundError('Document not found');
  const poll = pollsIn(doc.content).find((p) => p.id === pollId);
  if (!poll) throw new NotFoundError('Poll not found');
  if (poll.closed) throw new ValidationError('This poll is closed');

  const picked = [...new Set(optionIds)];
  if (picked.some((id) => !poll.optionIds.includes(id))) {
    throw new ValidationError('The vote must be for options of this poll');
  }
  if (!poll.multiple && picked.length > 1) throw new ValidationError('This poll takes one option');

  await db
    .insert(pollVotes)
    .values({ id: createId(), documentId, pollId, profileId, optionIds: picked })
    .onConflictDoUpdate({
      target: [pollVotes.documentId, pollVotes.pollId, pollVotes.profileId],
      set: { optionIds: picked, updatedAt: new Date() },
    });

  const [result] = await resultsOf(documentId, [poll], doc.authorId === profileId, profileId);
  return result!;
}
