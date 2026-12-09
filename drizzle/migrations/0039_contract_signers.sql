CREATE TABLE "contract_signers" (
	"id" text PRIMARY KEY NOT NULL,
	"contract_id" text NOT NULL,
	"party_id" text NOT NULL,
	"profile_id" text,
	"token" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "contract_signers_token_unique" UNIQUE("token"),
	CONSTRAINT "contract_signers_party_uq" UNIQUE("contract_id","party_id")
);
--> statement-breakpoint
ALTER TABLE "contract_signers" ADD CONSTRAINT "contract_signers_contract_id_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contracts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_signers" ADD CONSTRAINT "contract_signers_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "contract_signers_profile_idx" ON "contract_signers" USING btree ("profile_id");