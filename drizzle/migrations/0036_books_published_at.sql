-- Hand-added backfill (see AGENTS.md): a book already published takes its
-- authorship signature time as its publication date, else its last update.
ALTER TABLE "books" ADD COLUMN "published_at" timestamp;--> statement-breakpoint
UPDATE "books" SET "published_at" = COALESCE(("authorship"->>'signedAt')::timestamptz AT TIME ZONE 'UTC', "updated_at") WHERE "status" = 'published';
