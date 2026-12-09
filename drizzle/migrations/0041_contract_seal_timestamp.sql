ALTER TABLE "contract_seals" ADD COLUMN "timestamp" jsonb;--> statement-breakpoint
ALTER TABLE "contract_seals" ADD COLUMN "timestamp_tries" integer DEFAULT 0 NOT NULL;