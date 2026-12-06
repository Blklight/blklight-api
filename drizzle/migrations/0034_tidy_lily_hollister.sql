ALTER TABLE "book_chapters" ALTER COLUMN "document_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "book_chapters" ADD COLUMN "kind" text DEFAULT 'chapter' NOT NULL;--> statement-breakpoint
ALTER TABLE "book_chapters" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "book_chapters" ADD COLUMN "content" jsonb;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "cover_style" jsonb;--> statement-breakpoint
ALTER TABLE "book_chapters" ADD CONSTRAINT "book_chapters_kind" CHECK ("book_chapters"."kind" IN ('dedication', 'epigraph', 'preface', 'toc', 'chapter', 'afterword', 'acknowledgements', 'about')
      AND ("book_chapters"."document_id" IS NULL OR ("book_chapters"."kind" = 'chapter' AND "book_chapters"."content" IS NULL))
      AND ("book_chapters"."kind" <> 'toc' OR "book_chapters"."content" IS NULL));