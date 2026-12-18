import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { db } from '../../db/index';
import { profiles } from '../profiles/profiles.schema';
import { users } from '../auth/auth.schema';
import { categories } from '../categories/categories.schema';
import { documents, documentTypes, NOTEBOOK_PAGE_TYPE } from '../documents/documents.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { signDocument } from '../signatures/signatures.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { extractHeadings, type HeadingItem } from '../../utils/toc';
import { matchUsername } from '../../utils/username';
import {
  trails,
  trailCategories,
  trailItems,
  trailItemProgress,
  trailProgress,
  trailSections,
  type Trail,
  type TrailItem,
  type TrailSection,
} from './trails.schema';
import type {
  AddItemInput,
  CreateSectionInput,
  CreateTrailInput,
  UpdateItemInput,
  UpdateSectionInput,
  UpdateTrailInput,
} from './trails.zod';

export interface Authorship {
  authorName: string;
  username: string;
  documentHash: string;
  publicIdentifier: string;
  hmac: string;
  signedAt: string;
}

interface Person {
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface TrailFull {
  id: string;
  title: string;
  description: string | null;
  slug: string;
  status: string;
  code: string | null;
  author: Person;
  category: { id: string; name: string; slug: string } | null;
  authorship: Authorship | null;
  sections: { id: string; title: string; color: string | null; position: number }[];
  items: {
    id: string;
    position: number;
    sectionId: string | null;
    introText: string | null;
    stamp: string | null;
    document: {
      id: string;
      /** Only on the author's own trail: readers get published documents alone. */
      status?: string;
      title: string;
      abstract: string | null;
      slug: string;
      typeName: string;
      publishedAt: Date | null;
      author: Person;
      authorship: Authorship | null;
      headings: HeadingItem[];
    };
    progress?: { isRead: boolean; readAt: Date | null };
  }[];
  progress?: { lastItemId: string | null };
}

export interface TrailCard {
  id: string;
  title: string;
  slug: string;
  status: string;
  code: string | null;
  itemCount: number;
  updatedAt: Date;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Lowercase, accents folded, hyphens: "Trilha sem título" -> "trilha-sem-titulo". */
function slugify(title: string): string {
  return (
    title
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 100) || 'trilha'
  );
}

/** First free slug for the author, skipping the trail itself when renaming. */
async function uniqueSlug(authorId: string, base: string, excludeId?: string): Promise<string> {
  for (let n = 0; ; n++) {
    const slug = n === 0 ? base : `${base}-${n}`;
    const [taken] = await db
      .select({ id: trails.id })
      .from(trails)
      .where(and(eq(trails.authorId, authorId), eq(trails.slug, slug)))
      .limit(1);
    if (!taken || taken.id === excludeId) return slug;
  }
}

async function assertCategory(categoryId: string): Promise<void> {
  const [cat] = await db.select({ id: categories.id }).from(categories).where(eq(categories.id, categoryId)).limit(1);
  if (!cat) throw new ValidationError('Category not found');
}

async function setCategory(trailId: string, categoryId: string | null): Promise<void> {
  await db.delete(trailCategories).where(eq(trailCategories.trailId, trailId));
  if (categoryId) await db.insert(trailCategories).values({ trailId, categoryId });
}

/** The author's live trail, or NotFound (same answer for missing and not owned). */
async function ownTrail(authorId: string, id: string): Promise<Trail> {
  const [trail] = await db
    .select()
    .from(trails)
    .where(and(eq(trails.id, id), eq(trails.authorId, authorId), isNull(trails.deletedAt)))
    .limit(1);
  if (!trail) throw new NotFoundError('Trail not found');
  return trail;
}

async function ownItem(authorId: string, trailId: string, itemId: string): Promise<TrailItem> {
  await ownTrail(authorId, trailId);
  const [item] = await db
    .select()
    .from(trailItems)
    .where(and(eq(trailItems.id, itemId), eq(trailItems.trailId, trailId)))
    .limit(1);
  if (!item) throw new NotFoundError('Item not found');
  return item;
}

async function ownSection(authorId: string, trailId: string, sectionId: string): Promise<TrailSection> {
  await ownTrail(authorId, trailId);
  const [section] = await db
    .select()
    .from(trailSections)
    .where(and(eq(trailSections.id, sectionId), eq(trailSections.trailId, trailId)))
    .limit(1);
  if (!section) throw new NotFoundError('Section not found');
  return section;
}

async function assertSectionOf(trailId: string, sectionId: string): Promise<void> {
  const [section] = await db
    .select({ id: trailSections.id })
    .from(trailSections)
    .where(and(eq(trailSections.id, sectionId), eq(trailSections.trailId, trailId)))
    .limit(1);
  if (!section) throw new ValidationError('Section not found in this trail');
}

async function itemOrder(tx: Tx, trailId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: trailItems.id })
    .from(trailItems)
    .where(eq(trailItems.trailId, trailId))
    .orderBy(asc(trailItems.position), asc(trailItems.createdAt));
  return rows.map((r) => r.id);
}

/** `order` with `id` moved to 1-based `position` (clamped to the list). */
export function moveTo(order: string[], id: string, position: number): string[] {
  const rest = order.filter((x) => x !== id);
  const at = Math.min(Math.max(position - 1, 0), rest.length);
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/**
 * Writes positions 1..n in the given order, in two passes (all negative first)
 * so the (trail, position) unique constraint never sees a duplicate mid-way.
 */
async function renumber(tx: Tx, trailId: string, order: string[]): Promise<void> {
  if (order.length === 0) return;
  await tx
    .update(trailItems)
    .set({ position: sql`-${trailItems.position}` })
    .where(eq(trailItems.trailId, trailId));
  for (const [i, id] of order.entries()) {
    await tx.update(trailItems).set({ position: i + 1, updatedAt: new Date() }).where(eq(trailItems.id, id));
  }
}

/**
 * The author's next cover code. Deleted trails count too, so a number is never
 * used twice; the lock keeps two trails created at once from sharing one.
 */
async function nextCode(tx: Tx, authorId: string): Promise<string> {
  await tx.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, authorId)).for('update');
  const [row] = await tx
    .select({ max: sql<number>`coalesce(max(substring(${trails.code} from '^TRL-([0-9]{1,6})$')::int), 0)` })
    .from(trails)
    .where(eq(trails.authorId, authorId));
  return `TRL-${String(Number(row?.max ?? 0) + 1).padStart(3, '0')}`;
}

const touch = (id: string) => db.update(trails).set({ updatedAt: new Date() }).where(eq(trails.id, id));

/* Trail */

export async function createTrail(authorId: string, data: CreateTrailInput): Promise<Trail> {
  if (data.categoryId) await assertCategory(data.categoryId);
  const now = new Date();
  const slug = await uniqueSlug(authorId, slugify(data.title));
  const trail = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(trails)
      .values({
        id: createId(),
        authorId,
        title: data.title,
        description: data.description ?? null,
        code: await nextCode(tx, authorId),
        slug,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return created!;
  });
  if (data.categoryId) await setCategory(trail.id, data.categoryId);
  return trail;
}

/** The slug follows the title only while the trail is a draft: a published address stays put. */
export async function updateTrail(authorId: string, id: string, data: UpdateTrailInput): Promise<Trail> {
  const trail = await ownTrail(authorId, id);
  if (data.categoryId) await assertCategory(data.categoryId);
  const updates: Partial<Trail> = { updatedAt: new Date() };
  if (data.title !== undefined) {
    updates.title = data.title;
    if (trail.status !== 'published') updates.slug = await uniqueSlug(authorId, slugify(data.title), id);
  }
  if (data.description !== undefined) updates.description = data.description;
  const updated = await db.transaction(async (tx) => {
    // A trail from before codes were automatic gets its own on the first edit.
    if (!trail.code) updates.code = await nextCode(tx, authorId);
    const [row] = await tx.update(trails).set(updates).where(eq(trails.id, id)).returning();
    return row!;
  });
  if (data.categoryId !== undefined) await setCategory(id, data.categoryId);
  return updated;
}

export async function publishTrail(authorId: string, id: string): Promise<Trail> {
  const trail = await ownTrail(authorId, id);
  if (trail.status === 'published') throw new ValidationError('Trail is already published');
  const [item] = await db
    .select({ id: trailItems.id })
    .from(trailItems)
    .innerJoin(documents, eq(trailItems.documentId, documents.id))
    .where(and(eq(trailItems.trailId, id), eq(documents.status, 'published'), isNull(documents.deletedAt)))
    .limit(1);
  if (!item) throw new ValidationError('At least one published document is required to publish');
  const [cat] = await db.select().from(trailCategories).where(eq(trailCategories.trailId, id)).limit(1);
  if (!cat) throw new ValidationError('A category is required to publish a trail');

  const [profile] = await db.select().from(profiles).where(eq(profiles.id, authorId)).limit(1);
  if (!profile) throw new NotFoundError('Profile not found');
  const signed = await signDocument(
    profile.userId,
    JSON.stringify({ title: trail.title, description: trail.description, author: profile.username })
  );
  const authorship: Authorship = {
    authorName: profile.displayName ?? profile.username,
    username: profile.username,
    documentHash: signed.documentHash,
    publicIdentifier: signed.publicIdentifier,
    hmac: signed.signature,
    signedAt: new Date().toISOString(),
  };
  const [published] = await db
    .update(trails)
    .set({ status: 'published', authorship, updatedAt: new Date() })
    .where(eq(trails.id, id))
    .returning();
  return published!;
}

/** Back to draft: off the shelf and the public address. Readers' progress and notes stay. */
export async function unpublishTrail(authorId: string, id: string): Promise<Trail> {
  const trail = await ownTrail(authorId, id);
  if (trail.status !== 'published') throw new ValidationError('Trail is not published');
  const [draft] = await db
    .update(trails)
    .set({ status: 'draft', updatedAt: new Date() })
    .where(eq(trails.id, id))
    .returning();
  return draft!;
}

export async function deleteTrail(authorId: string, id: string): Promise<void> {
  await ownTrail(authorId, id);
  await db.update(trails).set({ deletedAt: new Date() }).where(eq(trails.id, id));
}

export async function listMyTrails(authorId: string): Promise<TrailCard[]> {
  return db
    .select({
      id: trails.id,
      title: trails.title,
      slug: trails.slug,
      status: trails.status,
      code: trails.code,
      itemCount: sql<number>`(select count(*)::int from trail_items ti where ti.trail_id = "trails"."id")`,
      updatedAt: trails.updatedAt,
    })
    .from(trails)
    .where(and(eq(trails.authorId, authorId), isNull(trails.deletedAt)))
    .orderBy(sql`${trails.updatedAt} desc`);
}

/* Reading */

export interface ShelfTrail {
  id: string;
  title: string;
  description: string | null;
  slug: string;
  code: string | null;
  itemCount: number;
  /** Tab colors in order, for the spine. */
  colors: string[];
  /** Tabs in order (title and color), for the panel beside the cover. */
  sections: { title: string; color: string | null }[];
  /** The signed-in reader's progress: documents read and where they stopped. */
  progress?: { read: number; lastSlug: string | null };
  updatedAt: Date;
}

/**
 * An author's published trails, for their shelf. A private author's shelf is
 * a 404 for anyone but them and accepted followers.
 * @param username - The author's username
 * @param profileId - The viewer's profile ID, when signed in
 */
export async function listAuthorTrails(username: string, profileId?: string): Promise<{ author: Person; trails: ShelfTrail[] }> {
  const [author] = await db
    .select({ id: profiles.id, username: profiles.username, displayName: profiles.displayName, avatarUrl: profiles.avatarUrl, isPrivate: profiles.isPrivate })
    .from(profiles)
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(and(matchUsername(profiles.username, username), isNull(profiles.deletedAt), isNull(users.deletedAt)))
    .limit(1);
  if (!author || !(await canViewAuthor(author.id, author.isPrivate, profileId))) {
    throw new NotFoundError('Profile not found');
  }
  const rows = await db
    .select({
      id: trails.id,
      title: trails.title,
      description: trails.description,
      slug: trails.slug,
      code: trails.code,
      updatedAt: trails.updatedAt,
      itemCount: sql<number>`(select count(*)::int from trail_items ti join documents d on d.id = ti.document_id where ti.trail_id = "trails"."id" and d.status = 'published' and d.deleted_at is null)`,
    })
    .from(trails)
    .where(and(eq(trails.authorId, author.id), eq(trails.status, 'published'), isNull(trails.deletedAt)))
    .orderBy(sql`${trails.updatedAt} desc`);
  const ids = rows.map((r) => r.id);
  const tabs = ids.length
    ? await db
        .select({ trailId: trailSections.trailId, title: trailSections.title, color: trailSections.color })
        .from(trailSections)
        .where(inArray(trailSections.trailId, ids))
        .orderBy(asc(trailSections.position))
    : [];

  const progress = new Map<string, { read: number; lastSlug: string | null }>();
  if (profileId && ids.length) {
    const reads = await db
      .select({ trailId: trailItems.trailId, read: sql<number>`count(*)::int` })
      .from(trailItemProgress)
      .innerJoin(trailItems, eq(trailItemProgress.itemId, trailItems.id))
      .where(and(eq(trailItemProgress.profileId, profileId), eq(trailItemProgress.isRead, true), inArray(trailItems.trailId, ids)))
      .groupBy(trailItems.trailId);
    const lasts = await db
      .select({ trailId: trailProgress.trailId, slug: documents.slug })
      .from(trailProgress)
      .innerJoin(trailItems, eq(trailProgress.lastItemId, trailItems.id))
      .innerJoin(documents, eq(trailItems.documentId, documents.id))
      .where(and(eq(trailProgress.profileId, profileId), inArray(trailProgress.trailId, ids)));
    for (const id of ids) {
      const read = reads.find((r) => r.trailId === id)?.read ?? 0;
      const lastSlug = lasts.find((l) => l.trailId === id)?.slug ?? null;
      if (read || lastSlug) progress.set(id, { read, lastSlug });
    }
  }

  return {
    author: { username: author.username, displayName: author.displayName, avatarUrl: author.avatarUrl },
    trails: rows.map((r) => {
      const own = tabs.filter((t) => t.trailId === r.id);
      return {
        ...r,
        colors: own.flatMap((t) => (t.color ? [t.color] : [])),
        sections: own.map(({ title, color }) => ({ title, color })),
        progress: progress.get(r.id),
      };
    }),
  };
}

/** A published trail; a private author's is a 404 for anyone but them and accepted followers. */
export function getPublicTrail(username: string, slug: string, profileId?: string): Promise<TrailFull> {
  return loadTrail(
    and(matchUsername(profiles.username, username), eq(trails.slug, slug), eq(trails.status, 'published')),
    profileId
  );
}

/** The author's own trail, draft or published, with its documents still to be published (editor). */
export function getOwnTrail(authorId: string, id: string): Promise<TrailFull> {
  return loadTrail(and(eq(trails.id, id), eq(trails.authorId, authorId)), authorId, true);
}

const asAuthorship = (value: unknown): Authorship | null => {
  if (!value) return null;
  const { userHash: _legacy, ...rest } = value as Authorship & { userHash?: string };
  return rest;
};

async function loadTrail(
  match: ReturnType<typeof and>,
  profileId?: string,
  includeUnpublished = false
): Promise<TrailFull> {
  const [trail] = await db
    .select({
      trail: trails,
      username: profiles.username,
      displayName: profiles.displayName,
      avatarUrl: profiles.avatarUrl,
      authorIsPrivate: profiles.isPrivate,
    })
    .from(trails)
    .innerJoin(profiles, eq(trails.authorId, profiles.id))
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(and(match, isNull(trails.deletedAt), isNull(profiles.deletedAt), isNull(users.deletedAt)))
    .limit(1);
  if (!trail || !(await canViewAuthor(trail.trail.authorId, trail.authorIsPrivate, profileId))) {
    throw new NotFoundError('Trail not found');
  }
  const id = trail.trail.id;

  const [category] = await db
    .select({ id: categories.id, name: categories.name, slug: categories.slug })
    .from(trailCategories)
    .innerJoin(categories, eq(trailCategories.categoryId, categories.id))
    .where(eq(trailCategories.trailId, id))
    .limit(1);

  const sections = await db
    .select({ id: trailSections.id, title: trailSections.title, color: trailSections.color, position: trailSections.position })
    .from(trailSections)
    .where(eq(trailSections.trailId, id))
    .orderBy(asc(trailSections.position), asc(trailSections.createdAt));

  // A deleted document drops out of the trail; an unpublished one shows only to the author.
  const rows = await db
    .select({
      item: trailItems,
      document: {
        id: documents.id,
        status: documents.status,
        title: documents.title,
        abstract: documents.abstract,
        slug: documents.slug,
        content: documents.content,
        publishedAt: documents.publishedAt,
        authorship: documents.authorship,
      },
      typeName: documentTypes.name,
      username: profiles.username,
      displayName: profiles.displayName,
      avatarUrl: profiles.avatarUrl,
    })
    .from(trailItems)
    .innerJoin(documents, eq(trailItems.documentId, documents.id))
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .where(
      and(
        eq(trailItems.trailId, id),
        includeUnpublished ? undefined : eq(documents.status, 'published'),
        isNull(documents.deletedAt)
      )
    )
    .orderBy(asc(trailItems.position));

  const read = new Map<string, { isRead: boolean; readAt: Date | null }>();
  let progress: TrailFull['progress'];
  if (profileId) {
    const [p] = await db
      .select({ lastItemId: trailProgress.lastItemId })
      .from(trailProgress)
      .where(and(eq(trailProgress.trailId, id), eq(trailProgress.profileId, profileId)))
      .limit(1);
    progress = p;
    if (rows.length > 0) {
      const marks = await db
        .select()
        .from(trailItemProgress)
        .where(and(eq(trailItemProgress.profileId, profileId), inArray(trailItemProgress.itemId, rows.map((r) => r.item.id))));
      for (const m of marks) read.set(m.itemId, { isRead: m.isRead, readAt: m.readAt });
    }
  }

  return {
    id,
    title: trail.trail.title,
    description: trail.trail.description,
    slug: trail.trail.slug,
    status: trail.trail.status,
    code: trail.trail.code,
    author: { username: trail.username, displayName: trail.displayName, avatarUrl: trail.avatarUrl },
    category: category ?? null,
    authorship: asAuthorship(trail.trail.authorship),
    sections,
    items: rows.map((r) => ({
      id: r.item.id,
      position: r.item.position,
      sectionId: r.item.sectionId,
      introText: r.item.introText,
      stamp: r.item.stamp,
      document: {
        id: r.document.id,
        ...(includeUnpublished && { status: r.document.status }),
        title: r.document.title,
        abstract: r.document.abstract,
        slug: r.document.slug,
        typeName: r.typeName,
        publishedAt: r.document.publishedAt,
        author: { username: r.username, displayName: r.displayName, avatarUrl: r.avatarUrl },
        authorship: asAuthorship(r.document.authorship),
        headings: extractHeadings(r.document.content as Parameters<typeof extractHeadings>[0]),
      },
      progress: read.get(r.item.id),
    })),
    progress,
  };
}

/** Marks an item read and the reader's place in the trail. */
export async function markRead(profileId: string, trailId: string, itemId: string): Promise<void> {
  const [item] = await db
    .select({ id: trailItems.id })
    .from(trailItems)
    .innerJoin(trails, eq(trailItems.trailId, trails.id))
    .where(and(eq(trailItems.id, itemId), eq(trailItems.trailId, trailId), eq(trails.status, 'published'), isNull(trails.deletedAt)))
    .limit(1);
  if (!item) throw new NotFoundError('Item not found');
  const now = new Date();
  await db
    .insert(trailProgress)
    .values({ id: createId(), profileId, trailId, lastItemId: itemId, updatedAt: now })
    .onConflictDoUpdate({ target: [trailProgress.profileId, trailProgress.trailId], set: { lastItemId: itemId, updatedAt: now } });
  await db
    .insert(trailItemProgress)
    .values({ id: createId(), profileId, itemId, isRead: true, readAt: now })
    .onConflictDoNothing({ target: [trailItemProgress.profileId, trailItemProgress.itemId] });
}

/* Items */

/**
 * Adds one of the author's documents; draft and published trails alike. A draft
 * reaches readers once it is published, so types that never are stay out.
 */
export async function addItem(authorId: string, trailId: string, data: AddItemInput): Promise<TrailItem> {
  await ownTrail(authorId, trailId);
  const [doc] = await db
    .select({ id: documents.id })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .where(
      and(
        eq(documents.id, data.documentId),
        eq(documents.authorId, authorId),
        isNull(documents.deletedAt),
        notInArray(documentTypes.name, ['contract', NOTEBOOK_PAGE_TYPE])
      )
    )
    .limit(1);
  if (!doc) throw new ValidationError('Document not found, not publishable, or not yours');
  const [dupe] = await db
    .select({ id: trailItems.id })
    .from(trailItems)
    .where(and(eq(trailItems.trailId, trailId), eq(trailItems.documentId, data.documentId)))
    .limit(1);
  if (dupe) throw new ValidationError('Document is already in this trail');
  if (data.sectionId) await assertSectionOf(trailId, data.sectionId);

  const id = createId();
  const now = new Date();
  await db.transaction(async (tx) => {
    const order = await itemOrder(tx, trailId);
    await renumber(tx, trailId, order);
    await tx.insert(trailItems).values({
      id,
      trailId,
      documentId: data.documentId,
      sectionId: data.sectionId ?? null,
      introText: data.introText ?? null,
      stamp: data.stamp ?? null,
      position: order.length + 1,
      createdAt: now,
      updatedAt: now,
    });
    if (data.position !== undefined) await renumber(tx, trailId, moveTo([...order, id], id, data.position));
  });
  await touch(trailId);
  const [item] = await db.select().from(trailItems).where(eq(trailItems.id, id)).limit(1);
  return item!;
}

export async function updateItem(authorId: string, trailId: string, itemId: string, data: UpdateItemInput): Promise<TrailItem> {
  const item = await ownItem(authorId, trailId, itemId);
  if (data.sectionId) await assertSectionOf(trailId, data.sectionId);
  const updates: Partial<TrailItem> = { updatedAt: new Date() };
  if (data.sectionId !== undefined) updates.sectionId = data.sectionId;
  if (data.introText !== undefined) updates.introText = data.introText;
  if (data.stamp !== undefined) updates.stamp = data.stamp;
  await db.transaction(async (tx) => {
    await tx.update(trailItems).set(updates).where(eq(trailItems.id, itemId));
    if (data.position !== undefined && data.position !== item.position) {
      await renumber(tx, trailId, moveTo(await itemOrder(tx, trailId), itemId, data.position));
    }
  });
  await touch(trailId);
  const [updated] = await db.select().from(trailItems).where(eq(trailItems.id, itemId)).limit(1);
  return updated!;
}

/** Readers' progress on the item goes with it; one who stopped there keeps the rest. */
export async function removeItem(authorId: string, trailId: string, itemId: string): Promise<void> {
  await ownItem(authorId, trailId, itemId);
  await db.transaction(async (tx) => {
    await tx.delete(trailItems).where(eq(trailItems.id, itemId));
    await renumber(tx, trailId, await itemOrder(tx, trailId));
  });
  await touch(trailId);
}

/** `order` lists every item the author sees; those of deleted documents go last. */
export async function reorderItems(authorId: string, trailId: string, order: string[]): Promise<void> {
  await ownTrail(authorId, trailId);
  const existing = await db
    .select({ id: trailItems.id, deletedAt: documents.deletedAt })
    .from(trailItems)
    .innerJoin(documents, eq(trailItems.documentId, documents.id))
    .where(eq(trailItems.trailId, trailId))
    .orderBy(asc(trailItems.position));
  const ids = new Set(existing.filter((r) => !r.deletedAt).map((r) => r.id));
  const gone = existing.filter((r) => r.deletedAt).map((r) => r.id);
  if (order.length !== ids.size || new Set(order).size !== order.length || order.some((id) => !ids.has(id))) {
    throw new ValidationError('The order must list every item of the trail once');
  }
  await db.transaction((tx) => renumber(tx, trailId, [...order, ...gone]));
  await touch(trailId);
}

/* Sections */

export async function createSection(authorId: string, trailId: string, data: CreateSectionInput): Promise<TrailSection> {
  await ownTrail(authorId, trailId);
  let position = data.position;
  if (position === undefined) {
    const [max] = await db
      .select({ max: sql<number>`coalesce(max(${trailSections.position}), 0)` })
      .from(trailSections)
      .where(eq(trailSections.trailId, trailId));
    position = Number(max?.max ?? 0) + 1;
  }
  const now = new Date();
  const [section] = await db
    .insert(trailSections)
    .values({ id: createId(), trailId, title: data.title, color: data.color ?? null, position, createdAt: now, updatedAt: now })
    .returning();
  await touch(trailId);
  return section!;
}

export async function updateSection(
  authorId: string,
  trailId: string,
  sectionId: string,
  data: UpdateSectionInput
): Promise<TrailSection> {
  await ownSection(authorId, trailId, sectionId);
  const [section] = await db
    .update(trailSections)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(trailSections.id, sectionId))
    .returning();
  await touch(trailId);
  return section!;
}

/** Its items stay in the trail, without a tab. */
export async function deleteSection(authorId: string, trailId: string, sectionId: string): Promise<void> {
  await ownSection(authorId, trailId, sectionId);
  await db.delete(trailSections).where(eq(trailSections.id, sectionId));
  await touch(trailId);
}
