ALTER TABLE "books" ADD COLUMN "face" text DEFAULT 'serif' NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_face" CHECK ("books"."face" in ('serif', 'sans', 'mono'));