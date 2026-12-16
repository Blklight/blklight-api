import { and, asc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { documents, documentStyles, NOTEBOOK_PAGE_TYPE } from '../documents/documents.schema';
import { annotations } from '../annotations/annotations.schema';
import { documentCategories } from '../categories/categories.schema';
import { highlights } from '../highlights/highlights.schema';
import { documentTags } from '../tags/tags.schema';
import { createDocument } from '../documents/documents.service';
import { getPublicDocument } from '../documents/documents.read.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { type Backlink, findBacklinks } from './notebook.links';
import { notebookPages } from './notebook.schema';
import type { AddSourceInput, CreatePageInput, MovePageInput } from './notebook.zod';

type Node = { id: string; title: string; parentId: string | null; position: number; archivedAt: Date | null };

export interface TreePage {
  id: string;
  title: string;
  parentId: string | null;
  position: number;
  updatedAt: Date;
}

/** Every node of the author's tree, archived ones included (moves and archiving need the whole shape). */
async function loadNodes(authorId: string): Promise<Node[]> {
  return db
    .select({ id: notebookPages.documentId, title: documents.title, parentId: notebookPages.parentId, position: notebookPages.position, archivedAt: notebookPages.archivedAt })
    .from(notebookPages)
    .innerJoin(documents, eq(documents.id, notebookPages.documentId))
    .where(and(eq(documents.authorId, authorId), isNull(documents.deletedAt)));
}

function own(nodes: Node[], id: string): Node {
  const node = nodes.find((n) => n.id === id && !n.archivedAt);
  if (!node) throw new NotFoundError('Page not found');
  return node;
}

/** The node and everything under it. */
function branch(nodes: Node[], id: string): string[] {
  const ids = [id];
  for (let i = 0; i < ids.length; i++) {
    for (const n of nodes) if (n.parentId === ids[i]) ids.push(n.id);
  }
  return ids;
}

export async function getTree(authorId: string): Promise<TreePage[]> {
  return db
    .select({ id: notebookPages.documentId, title: documents.title, parentId: notebookPages.parentId, position: notebookPages.position, updatedAt: documents.updatedAt })
    .from(notebookPages)
    .innerJoin(documents, eq(documents.id, notebookPages.documentId))
    .where(and(eq(documents.authorId, authorId), isNull(documents.deletedAt), isNull(notebookPages.archivedAt)))
    .orderBy(asc(notebookPages.position));
}

export async function createPage(authorId: string, input: CreatePageInput): Promise<TreePage> {
  const nodes = await loadNodes(authorId);
  const parentId = input.parentId ?? null;
  if (parentId) own(nodes, parentId);
  const position = Math.max(-1, ...nodes.filter((n) => n.parentId === parentId).map((n) => n.position)) + 1;

  const doc = await createDocument(authorId, { type: NOTEBOOK_PAGE_TYPE, title: input.title });
  try {
    await db.insert(notebookPages).values({ documentId: doc.id, parentId, position });
  } catch (error) {
    await db.update(documents).set({ deletedAt: new Date() }).where(eq(documents.id, doc.id));
    throw error;
  }
  return { id: doc.id, title: doc.title, parentId, position, updatedAt: doc.updatedAt };
}

export async function movePage(authorId: string, id: string, input: MovePageInput): Promise<void> {
  const nodes = await loadNodes(authorId);
  own(nodes, id);
  if (input.parentId) {
    own(nodes, input.parentId);
    if (branch(nodes, id).includes(input.parentId)) throw new ValidationError('A page cannot move inside itself');
  }
  const siblings = nodes
    .filter((n) => n.parentId === input.parentId && n.id !== id && !n.archivedAt)
    .sort((a, b) => a.position - b.position)
    .map((n) => n.id);
  siblings.splice(Math.min(input.position, siblings.length), 0, id);

  await db.transaction(async (tx) => {
    await tx.update(notebookPages).set({ parentId: input.parentId }).where(eq(notebookPages.documentId, id));
    for (const [position, siblingId] of siblings.entries()) {
      await tx.update(notebookPages).set({ position }).where(eq(notebookPages.documentId, siblingId));
    }
  });
}

/** Archives the page and everything under it. */
export async function archivePage(authorId: string, id: string): Promise<void> {
  const nodes = await loadNodes(authorId);
  own(nodes, id);
  await db
    .update(notebookPages)
    .set({ archivedAt: new Date() })
    .where(and(inArray(notebookPages.documentId, branch(nodes, id)), isNull(notebookPages.archivedAt)));
}

/** The archived node and what left the notebook with it (one archiving stamps one date on the whole branch). */
function archivedBranch(nodes: Node[], root: Node): string[] {
  const ids = [root.id];
  for (let i = 0; i < ids.length; i++) {
    for (const n of nodes) if (n.parentId === ids[i] && n.archivedAt?.getTime() === root.archivedAt?.getTime()) ids.push(n.id);
  }
  return ids;
}

export interface ArchivedPage {
  id: string;
  title: string;
  archivedAt: Date;
  /** Pages that left with it and come back with it. */
  inside: number;
  /** Where it goes back to; null for the top of the notebook (it was there, or its parent is archived too). */
  parent: { id: string; title: string } | null;
}

/** One entry for each archiving, the last first; pages taken along with it are only counted. */
export async function getArchived(authorId: string): Promise<ArchivedPage[]> {
  const nodes = await loadNodes(authorId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const roots = nodes
    .filter((n) => n.archivedAt && byId.get(n.parentId ?? '')?.archivedAt?.getTime() !== n.archivedAt.getTime())
    .sort((a, b) => b.archivedAt!.getTime() - a.archivedAt!.getTime());
  return roots.map((n) => {
    const parent = byId.get(n.parentId ?? '');
    return {
      id: n.id,
      title: n.title,
      archivedAt: n.archivedAt!,
      inside: archivedBranch(nodes, n).length - 1,
      parent: parent && !parent.archivedAt ? { id: parent.id, title: parent.title } : null,
    };
  });
}

/** Brings back a page with what was archived along with it, last among its siblings; at the top when its parent is gone. */
export async function restorePage(authorId: string, id: string): Promise<void> {
  const nodes = await loadNodes(authorId);
  const node = nodes.find((n) => n.id === id && n.archivedAt);
  if (!node) throw new NotFoundError('Archived page not found');
  const parentId = nodes.find((n) => n.id === node.parentId && !n.archivedAt)?.id ?? null;
  const position = Math.max(-1, ...nodes.filter((n) => n.parentId === parentId && !n.archivedAt).map((n) => n.position)) + 1;
  await db.transaction(async (tx) => {
    await tx.update(notebookPages).set({ archivedAt: null }).where(inArray(notebookPages.documentId, archivedBranch(nodes, node)));
    await tx.update(notebookPages).set({ parentId, position }).where(eq(notebookPages.documentId, id));
  });
}

/**
 * Deletes an archived page and what was archived with it, for good. A page archived on its own from inside it
 * stays archived, at the top: the person did not choose to delete that one.
 * shortcut: uploaded images stay in the bucket, another document may show them; remove them in the orphan cleanup.
 */
export async function deletePage(authorId: string, id: string): Promise<void> {
  const nodes = await loadNodes(authorId);
  const node = nodes.find((n) => n.id === id && n.archivedAt);
  if (!node) throw new NotFoundError('Archived page not found');
  const ids = archivedBranch(nodes, node);
  await db.transaction(async (tx) => {
    await tx
      .update(notebookPages)
      .set({ parentId: null })
      .where(and(inArray(notebookPages.parentId, ids), notInArray(notebookPages.documentId, ids)));
    for (const table of [annotations, highlights, documentTags, documentCategories, documentStyles]) {
      await tx.delete(table).where(inArray(table.documentId, ids));
    }
    // The tree nodes and the links to and from the pages go with the documents.
    await tx.delete(documents).where(inArray(documents.id, ids));
  });
}

/**
 * Files a passage of a published document at the end of a page, as a `source` block. The document must be
 * one the author can read; its title, type and author are copied so the block reads without a lookup.
 * Appended in SQL so text saved meanwhile is kept.
 */
export async function addSource(authorId: string, id: string, input: AddSourceInput): Promise<void> {
  own(await loadNodes(authorId), id);
  const doc = await getPublicDocument(input.username, input.slug, authorId);
  const node = {
    type: 'source',
    attrs: {
      documentId: doc.id,
      username: doc.author.username,
      slug: doc.slug,
      title: doc.title,
      typeName: doc.typeName,
      author: doc.author.displayName || doc.author.username,
      quote: input.quote.exact,
      prefix: input.quote.prefix,
      suffix: input.quote.suffix,
    },
  };
  const nodes: object[] = [node];
  if (input.comment) {
    const lines = input.comment.split(/\n+/).filter((line) => line.trim());
    nodes.push({
      type: 'note',
      attrs: { title: '', color: 'amarelo' },
      content: lines.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
    });
  }
  await db
    .update(documents)
    .set({
      content: sql`jsonb_set(coalesce(${documents.content}, '{"type":"doc"}'::jsonb), '{content}', coalesce(${documents.content}->'content', '[]'::jsonb) || ${JSON.stringify(nodes)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(eq(documents.id, id));
}

export async function getBacklinks(authorId: string, id: string): Promise<Backlink[]> {
  own(await loadNodes(authorId), id);
  return findBacklinks(authorId, id);
}
