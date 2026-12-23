CREATE TABLE "assessment_results" (
	"id" text PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"profile_id" text NOT NULL,
	"attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_public" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_results_profile_id_document_id_unique" UNIQUE("profile_id","document_id")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "is_assessment" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_results" ADD CONSTRAINT "assessment_results_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assessment_results_document_id_idx" ON "assessment_results" USING btree ("document_id");