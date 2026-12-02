CREATE TABLE "annotations" (
	"id" text PRIMARY KEY NOT NULL,
	"profile_id" text NOT NULL,
	"book_id" text,
	"document_id" text,
	"section_id" text,
	"anchor" jsonb,
	"text" text DEFAULT '' NOT NULL,
	"color" text,
	"board_x" real,
	"board_y" real,
	"board_w" real,
	"board_h" real,
	"visibility" text DEFAULT 'private' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_section_id_book_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."book_sections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "annotations_profile_id_book_id_idx" ON "annotations" USING btree ("profile_id","book_id");--> statement-breakpoint
CREATE INDEX "annotations_profile_id_document_id_idx" ON "annotations" USING btree ("profile_id","document_id");