import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../../db/index';
import { annotations } from '../annotations/annotations.schema';
import { documentTypes, documents } from '../documents/documents.schema';
import { canViewAuthor } from '../documents/documents.read.service';
import { profiles } from '../profiles/profiles.schema';
import { users } from '../auth/auth.schema';
import { NotFoundError } from '../../utils/errors';

/** shortcut: only the newest notes are listed, paginate when someone gets near this many. */
const MAX_NOTES = 1000;

/** Where a published document is now, and what it is called. */
export interface DocumentRef {
  id: string;
  username: string;
  slug: string;
  title: string;
  typeName: string;
  author: string;
}

export interface ReadingGroup {
  documentId: string;
  /** Null when the reader can no longer open the document; the notes on it are still theirs. */
  document: DocumentRef | null;
  notes: { id: string; anchor: unknown; text: string; color: string | null; createdAt: Date }[];
}

/** The documents among `ids` that this reader can open on the platform. */
async function findReadable(profileId: string, ids: string[]): Promise<Map<string, DocumentRef>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: documents.id,
      slug: documents.slug,
      title: documents.title,
      typeName: documentTypes.name,
      username: profiles.username,
      displayName: profiles.displayName,
      authorId: profiles.id,
      isPrivate: profiles.isPrivate,
    })
    .from(documents)
    .innerJoin(documentTypes, eq(documents.typeId, documentTypes.id))
    .innerJoin(profiles, eq(documents.authorId, profiles.id))
    .innerJoin(users, eq(profiles.userId, users.id))
    .where(and(inArray(documents.id, ids), eq(documents.status, 'published'), isNull(documents.deletedAt), isNull(profiles.deletedAt), isNull(users.deletedAt)));

  const hidden = new Set<string>();
  for (const authorId of new Set(rows.filter((row) => row.isPrivate).map((row) => row.authorId))) {
    if (!(await canViewAuthor(authorId, true, profileId))) hidden.add(authorId);
  }
  return new Map(
    rows
      .filter((row) => !hidden.has(row.authorId))
      .map(({ id, slug, title, typeName, username, displayName }) => [id, { id, slug, title, typeName, username, author: displayName || username }]),
  );
}

/** A filed source keeps the document's id: this finds it again after its address changed. */
export async function getDocumentRef(profileId: string, id: string): Promise<DocumentRef> {
  const ref = (await findReadable(profileId, [id])).get(id);
  if (!ref) throw new NotFoundError('Document not found');
  return ref;
}

/** Everything the reader marked or commented on documents, by document, the last one annotated first. */
export async function getReading(profileId: string): Promise<ReadingGroup[]> {
  const rows = await db
    .select({ id: annotations.id, documentId: annotations.documentId, anchor: annotations.anchor, text: annotations.text, color: annotations.color, createdAt: annotations.createdAt })
    .from(annotations)
    .where(and(eq(annotations.profileId, profileId), isNotNull(annotations.documentId)))
    .orderBy(desc(annotations.createdAt))
    .limit(MAX_NOTES);

  const groups = new Map<string, ReadingGroup>();
  for (const { documentId, ...note } of rows) {
    const id = documentId!;
    const group = groups.get(id) ?? { documentId: id, document: null, notes: [] };
    group.notes.unshift(note);
    groups.set(id, group);
  }
  const readable = await findReadable(profileId, [...groups.keys()]);
  for (const group of groups.values()) group.document = readable.get(group.documentId) ?? null;
  return [...groups.values()];
}
