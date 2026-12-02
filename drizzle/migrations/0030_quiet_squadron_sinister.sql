CREATE TABLE "book_sections" (
	"id" text PRIMARY KEY NOT NULL,
	"book_id" text NOT NULL,
	"title" text NOT NULL,
	"color" text,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "book_chapters" ADD COLUMN "section_id" text;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "code" text;--> statement-breakpoint
ALTER TABLE "book_sections" ADD CONSTRAINT "book_sections_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "book_sections_book_id_idx" ON "book_sections" USING btree ("book_id");--> statement-breakpoint
ALTER TABLE "book_chapters" ADD CONSTRAINT "book_chapters_section_id_book_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."book_sections"("id") ON DELETE set null ON UPDATE no action;