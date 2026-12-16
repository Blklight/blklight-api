import { and, asc, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../../db/index';
import { documents } from '../documents/documents.schema';
import { documentLinks, notebookPages } from './notebook.schema';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type JsonNode = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: JsonNode[] };

/** A paragraph that links to a page: its text, and the linked pages by id (the reader of it knows the titles). */
export type LinkExcerpt = ({ text: string } | { pageId: string })[];

export interface Backlink {
  id: string;
  excerpts: LinkExcerpt[];
}

const linkedPage = (node: JsonNode): string | null =>
  node.type === 'pageLink' && typeof node.attrs?.pageId === 'string' ? node.attrs.pageId : null;

const walk = (node: JsonNode, visit: (node: JsonNode) => void): void => {
  visit(node);
  for (const child of node.content ?? []) walk(child, visit);
};

/** Ids of the pages a body links to. */
export function linkedPages(content: unknown): string[] {
  const ids = new Set<string>();
  walk((content ?? {}) as JsonNode, (node) => {
    const id = linkedPage(node);
    if (id) ids.add(id);
  });
  return [...ids];
}

/** The paragraphs of a body that link to `pageId`. */
export function excerptsLinking(content: unknown, pageId: string): LinkExcerpt[] {
  const excerpts: LinkExcerpt[] = [];
  walk((content ?? {}) as JsonNode, (node) => {
    if (!node.content?.some((child) => linkedPage(child) === pageId)) return;
    excerpts.push(
      node.content.flatMap((child): LinkExcerpt => {
        const id = linkedPage(child);
        if (id) return [{ pageId: id }];
        return child.text ? [{ text: child.text }] : child.type === 'hardBreak' ? [{ text: ' ' }] : [];
      }),
    );
  });
  return excerpts;
}

/** Makes the stored links match the body just saved. Only the author's own pages count, never the page itself. */
export async function syncPageLinks(tx: Tx, authorId: string, fromId: string, content: unknown): Promise<void> {
  const wanted = linkedPages(content).filter((id) => id !== fromId);
  await tx
    .delete(documentLinks)
    .where(and(eq(documentLinks.fromId, fromId), wanted.length ? notInArray(documentLinks.toId, wanted) : undefined));
  if (wanted.length === 0) return;
  const pages = await tx
    .select({ id: notebookPages.documentId })
    .from(notebookPages)
    .innerJoin(documents, eq(documents.id, notebookPages.documentId))
    .where(and(eq(documents.authorId, authorId), inArray(notebookPages.documentId, [...wanted, fromId])));
  if (!pages.some((page) => page.id === fromId)) return;
  const rows = pages.filter((page) => page.id !== fromId).map((page) => ({ fromId, toId: page.id }));
  if (rows.length) await tx.insert(documentLinks).values(rows).onConflictDoNothing();
}

/** Links between the author's open pages: an archived end hides the link. */
export async function getLinks(authorId: string): Promise<{ from: string; to: string }[]> {
  const toPage = alias(notebookPages, 'to_page');
  return db
    .select({ from: documentLinks.fromId, to: documentLinks.toId })
    .from(documentLinks)
    .innerJoin(documents, eq(documents.id, documentLinks.fromId))
    .innerJoin(notebookPages, eq(notebookPages.documentId, documentLinks.fromId))
    .innerJoin(toPage, eq(toPage.documentId, documentLinks.toId))
    .where(and(eq(documents.authorId, authorId), isNull(documents.deletedAt), isNull(notebookPages.archivedAt), isNull(toPage.archivedAt)));
}

/** Pages that link to this one, with the paragraphs where they do. The caller checks the page is the author's. */
export async function findBacklinks(authorId: string, pageId: string): Promise<Backlink[]> {
  const pages = await db
    .select({ id: documents.id, content: documents.content })
    .from(documentLinks)
    .innerJoin(documents, eq(documents.id, documentLinks.fromId))
    .innerJoin(notebookPages, eq(notebookPages.documentId, documentLinks.fromId))
    .where(and(eq(documentLinks.toId, pageId), eq(documents.authorId, authorId), isNull(documents.deletedAt), isNull(notebookPages.archivedAt)))
    .orderBy(asc(documents.title));
  return pages.map(({ id, content }) => ({ id, excerpts: excerptsLinking(content, pageId) }));
}
