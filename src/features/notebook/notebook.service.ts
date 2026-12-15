import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { documents, NOTEBOOK_PAGE_TYPE } from '../documents/documents.schema';
import { createDocument } from '../documents/documents.service';
import { getPublicDocument } from '../documents/documents.read.service';
import { NotFoundError, ValidationError } from '../../utils/errors';
import { type Backlink, findBacklinks } from './notebook.links';
import { notebookPages } from './notebook.schema';
import type { AddSourceInput, CreatePageInput, MovePageInput } from './notebook.zod';

type Node = { id: string; parentId: string | null; position: number; archivedAt: Date | null };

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
    .select({ id: notebookPages.documentId, parentId: notebookPages.parentId, position: notebookPages.position, archivedAt: notebookPages.archivedAt })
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
