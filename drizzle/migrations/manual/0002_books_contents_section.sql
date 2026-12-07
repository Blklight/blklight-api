-- Manual migration — NOT registered in drizzle/migrations/meta/_journal.json.
-- Applied manually, never by `npm run db:migrate` (see AGENTS.md > Migration Process).
--
-- Why: migration 0034 turned book_chapters into the book's typed sections, and
-- the contents page became a section (kind 'toc') the author can move or
-- remove. New books get one on creation; books created before that need one so
-- their readers keep the contents page they had. Each existing book gets a
-- 'toc' section at position 1 and its other sections move down one.
--
-- Positions shift in two passes (negative first) so the (book_id, position)
-- unique constraint never sees two sections on one position.

BEGIN;

UPDATE "book_chapters" SET "position" = -"position"
WHERE "book_id" IN (
  SELECT b."id" FROM "books" b
  WHERE NOT EXISTS (SELECT 1 FROM "book_chapters" c WHERE c."book_id" = b."id" AND c."kind" = 'toc')
);

UPDATE "book_chapters" SET "position" = -"position" + 1 WHERE "position" < 0;

INSERT INTO "book_chapters" ("id", "book_id", "kind", "position", "created_at", "updated_at")
SELECT 'toc' || substr(md5(b."id"), 1, 21), b."id", 'toc', 1, now(), now()
FROM "books" b
WHERE NOT EXISTS (SELECT 1 FROM "book_chapters" c WHERE c."book_id" = b."id" AND c."kind" = 'toc');

COMMIT;
