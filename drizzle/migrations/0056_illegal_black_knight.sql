CREATE TABLE "poll_votes" (
	"id" text PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"poll_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"option_ids" text[] NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "poll_votes_document_id_poll_id_profile_id_unique" UNIQUE("document_id","poll_id","profile_id")
);
--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "poll_votes_profile_id_idx" ON "poll_votes" USING btree ("profile_id");