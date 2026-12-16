import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index';
import { documents } from '../documents/documents.schema';
import { notebookPages } from './notebook.schema';

type JsonNode = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: JsonNode[] };

export interface SearchHit {
  id: string;
  title: string;
  /** The text around the first match in the body; null when only the title has it. */
  excerpt: string | null;
}

const MAX_HITS = 20;
const BEFORE = 40;
const AFTER = 120;

/** Without accents or case, one character for each in the original, so a position in one is a position in the other. */
const fold = (text: string): string =>
  Array.from({ length: text.length }, (_, i) => text[i]!.normalize('NFD')[0]!.toLowerCase()[0]!).join('');

/** Text kept in attributes: a note's title, a source's passage, a code block's output. */
const WRITTEN: Record<string, string[]> = { note: ['title'], source: ['title', 'author', 'quote'], codeBlock: ['filename', 'caption', 'output'] };

/** What a page says, as one line; `[[links]]` read as the linked page's title. */
export function pageText(content: unknown, titles: Map<string, string>): string {
  const read = (node: JsonNode): string => {
    if (node.text) return node.text;
    if (node.type === 'pageLink') return titles.get(String(node.attrs?.pageId)) ?? '';
    const inner = node.content ?? [];
    const inline = inner.some((child) => child.type === 'text' || child.type === 'pageLink');
    const attrs = (WRITTEN[node.type ?? ''] ?? []).map((key) => node.attrs?.[key]).filter((value) => typeof value === 'string');
    return [...attrs, inner.map(read).join(inline ? '' : ' ')].join(' ');
  };
  return read((content ?? {}) as JsonNode).replace(/\s+/g, ' ').trim();
}

/** The match with some text around it, cut at words. */
function excerptAt(text: string, at: number, length: number): string {
  const from = at <= BEFORE ? 0 : text.indexOf(' ', at - BEFORE) + 1 || at;
  const start = Math.min(from, at);
  const limit = at + length + AFTER;
  const end = limit >= text.length ? text.length : Math.max(text.lastIndexOf(' ', limit), at + length);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/**
 * The author's open pages with the text in the title or the body: titles first, then the last edited.
 * shortcut: reads every page of the author each time, move to a Postgres text index when notebooks pass ~1000 pages.
 */
export async function searchPages(authorId: string, query: string): Promise<SearchHit[]> {
  const needle = fold(query.trim().replace(/\s+/g, ' '));
  const pages = await db
    .select({ id: documents.id, title: documents.title, content: documents.content })
    .from(notebookPages)
    .innerJoin(documents, eq(documents.id, notebookPages.documentId))
    .where(and(eq(documents.authorId, authorId), isNull(documents.deletedAt), isNull(notebookPages.archivedAt)))
    .orderBy(desc(documents.updatedAt));
  const titles = new Map(pages.map((page) => [page.id, page.title]));

  const named: SearchHit[] = [];
  const others: SearchHit[] = [];
  for (const { id, title, content } of pages) {
    const text = pageText(content, titles);
    const at = fold(text).indexOf(needle);
    const hit = { id, title, excerpt: at < 0 ? null : excerptAt(text, at, needle.length) };
    if (fold(title).includes(needle)) named.push(hit);
    else if (at >= 0) others.push(hit);
  }
  return [...named, ...others].slice(0, MAX_HITS);
}
