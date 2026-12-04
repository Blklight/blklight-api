-- Drops what books carried for trails (now in the trail tables, see 0032).
-- Hand-edited after `drizzle-kit generate`: DROP TABLE ... CASCADE already removes
-- book_chapters' foreign key to book_sections, so its explicit drop uses IF EXISTS.

ALTER TABLE "book_sections" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "book_sections" CASCADE;--> statement-breakpoint
ALTER TABLE "annotations" DROP CONSTRAINT "annotations_book_id_books_id_fk";
--> statement-breakpoint
ALTER TABLE "book_chapters" DROP CONSTRAINT IF EXISTS "book_chapters_section_id_book_sections_id_fk";
--> statement-breakpoint
DROP INDEX "annotations_profile_id_book_id_idx";--> statement-breakpoint
ALTER TABLE "annotations" DROP COLUMN "book_id";--> statement-breakpoint
ALTER TABLE "book_chapters" DROP COLUMN "section_id";--> statement-breakpoint
ALTER TABLE "books" DROP COLUMN "code";