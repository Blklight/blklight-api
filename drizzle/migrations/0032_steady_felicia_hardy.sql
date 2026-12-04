-- Trails get their own tables; books stay for continuous reading.
--
-- Hand-edited after `drizzle-kit generate` to add a data backfill (allowed by
-- AGENTS.md, precedents 0020 and 0022). Every book that is in fact a trail
-- (has a code, tabs or reader notes; until now trails rode on books) is copied
-- into the trail tables with the same ids, its notes move from book_id to
-- trail_id, and its rows are removed from the book tables. The book-only
-- columns (books.code, book_sections, book_chapters.section_id,
-- annotations.book_id) are dropped in the next migration.

CREATE TABLE "trail_categories" (
	"trail_id" text PRIMARY KEY NOT NULL,
	"category_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trail_item_progress" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"item_id" text NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"read_at" timestamp,
	CONSTRAINT "trail_item_progress_profile_item_unique" UNIQUE("profile_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "trail_items" (
	"id" text PRIMARY KEY NOT NULL,
	"trail_id" text NOT NULL,
	"document_id" text NOT NULL,
	"section_id" text,
	"position" integer NOT NULL,
	"intro_text" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "trail_items_trail_document_unique" UNIQUE("trail_id","document_id"),
	CONSTRAINT "trail_items_trail_position_unique" UNIQUE("trail_id","position")
);
--> statement-breakpoint
CREATE TABLE "trail_progress" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"trail_id" text NOT NULL,
	"last_item_id" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "trail_progress_profile_trail_unique" UNIQUE("profile_id","trail_id")
);
--> statement-breakpoint
CREATE TABLE "trail_sections" (
	"id" text PRIMARY KEY NOT NULL,
	"trail_id" text NOT NULL,
	"title" text NOT NULL,
	"color" text,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trails" (
	"id" text PRIMARY KEY NOT NULL,
	"author_id" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"code" text,
	"slug" text NOT NULL,
	"authorship" jsonb,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "trails_author_slug_unique" UNIQUE("author_id","slug")
);
--> statement-breakpoint
ALTER TABLE "annotations" DROP CONSTRAINT "annotations_section_id_book_sections_id_fk";
--> statement-breakpoint
ALTER TABLE "annotations" ADD COLUMN "trail_id" text;--> statement-breakpoint
ALTER TABLE "trail_categories" ADD CONSTRAINT "trail_categories_trail_id_trails_id_fk" FOREIGN KEY ("trail_id") REFERENCES "public"."trails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_categories" ADD CONSTRAINT "trail_categories_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_item_progress" ADD CONSTRAINT "trail_item_progress_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_item_progress" ADD CONSTRAINT "trail_item_progress_item_id_trail_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."trail_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_items" ADD CONSTRAINT "trail_items_trail_id_trails_id_fk" FOREIGN KEY ("trail_id") REFERENCES "public"."trails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_items" ADD CONSTRAINT "trail_items_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_items" ADD CONSTRAINT "trail_items_section_id_trail_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."trail_sections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_progress" ADD CONSTRAINT "trail_progress_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_progress" ADD CONSTRAINT "trail_progress_trail_id_trails_id_fk" FOREIGN KEY ("trail_id") REFERENCES "public"."trails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_progress" ADD CONSTRAINT "trail_progress_last_item_id_trail_items_id_fk" FOREIGN KEY ("last_item_id") REFERENCES "public"."trail_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trail_sections" ADD CONSTRAINT "trail_sections_trail_id_trails_id_fk" FOREIGN KEY ("trail_id") REFERENCES "public"."trails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trails" ADD CONSTRAINT "trails_author_id_profiles_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trail_sections_trail_id_idx" ON "trail_sections" USING btree ("trail_id");--> statement-breakpoint
CREATE TEMP TABLE _trail_books AS SELECT b.id FROM books b WHERE b.code IS NOT NULL OR EXISTS (SELECT 1 FROM book_sections s WHERE s.book_id = b.id) OR EXISTS (SELECT 1 FROM annotations a WHERE a.book_id = b.id);--> statement-breakpoint
INSERT INTO trails (id, author_id, status, title, description, code, slug, authorship, deleted_at, created_at, updated_at) SELECT id, author_id, status, title, description, code, slug, authorship, deleted_at, created_at, updated_at FROM books WHERE id IN (SELECT id FROM _trail_books);--> statement-breakpoint
INSERT INTO trail_categories (trail_id, category_id) SELECT book_id, category_id FROM book_category WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
INSERT INTO trail_sections (id, trail_id, title, color, position, created_at, updated_at) SELECT id, book_id, title, color, position, created_at, updated_at FROM book_sections WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
INSERT INTO trail_items (id, trail_id, document_id, section_id, position, intro_text, created_at, updated_at) SELECT id, book_id, document_id, section_id, position, intro_text, created_at, updated_at FROM book_chapters WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
INSERT INTO trail_progress (id, profile_id, trail_id, last_item_id, updated_at) SELECT id, profile_id, book_id, last_chapter_id, updated_at FROM book_progress WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
INSERT INTO trail_item_progress (id, profile_id, item_id, is_read, read_at) SELECT p.id, p.profile_id, p.chapter_id, p.is_read, p.read_at FROM book_chapter_progress p JOIN book_chapters c ON c.id = p.chapter_id WHERE c.book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
UPDATE annotations SET trail_id = book_id, book_id = NULL WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM book_chapter_progress WHERE chapter_id IN (SELECT id FROM book_chapters WHERE book_id IN (SELECT id FROM _trail_books));--> statement-breakpoint
DELETE FROM book_progress WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM book_chapters WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM book_sections WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM book_category WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM book_tags WHERE book_id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DELETE FROM books WHERE id IN (SELECT id FROM _trail_books);--> statement-breakpoint
DROP TABLE _trail_books;--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_trail_id_trails_id_fk" FOREIGN KEY ("trail_id") REFERENCES "public"."trails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_section_id_trail_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."trail_sections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "annotations_profile_id_trail_id_idx" ON "annotations" USING btree ("profile_id","trail_id");