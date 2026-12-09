CREATE TABLE "contract_sign_codes" (
	"contract_id" text NOT NULL,
	"party_id" text NOT NULL,
	"version" integer NOT NULL,
	"code_hash" text NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp NOT NULL,
	"sent_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "contract_sign_codes_contract_id_party_id_pk" PRIMARY KEY("contract_id","party_id")
);
--> statement-breakpoint
ALTER TABLE "contract_sign_codes" ADD CONSTRAINT "contract_sign_codes_contract_id_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contracts"("id") ON DELETE cascade ON UPDATE no action;