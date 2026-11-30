CREATE TABLE "invoice_brands" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_profile_id" text,
	"owner_org_id" text,
	"data" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_brands_one_owner" CHECK (num_nonnulls("invoice_brands"."owner_profile_id", "invoice_brands"."owner_org_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "invoice_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_profile_id" text,
	"owner_org_id" text,
	"name" text NOT NULL,
	"email" text DEFAULT '' NOT NULL,
	"tax_id" text DEFAULT '' NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_clients_one_owner" CHECK (num_nonnulls("invoice_clients"."owner_profile_id", "invoice_clients"."owner_org_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_profile_id" text,
	"owner_org_id" text,
	"created_by" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"number" integer NOT NULL,
	"client_id" text,
	"contract_document_id" text,
	"public_token" text,
	"data" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_public_token_unique" UNIQUE("public_token"),
	CONSTRAINT "invoices_one_owner" CHECK (num_nonnulls("invoices"."owner_profile_id", "invoices"."owner_org_id") = 1),
	CONSTRAINT "invoices_kind" CHECK ("invoices"."kind" IN ('quote', 'invoice'))
);
--> statement-breakpoint
ALTER TABLE "invoice_brands" ADD CONSTRAINT "invoice_brands_owner_profile_id_profiles_id_fk" FOREIGN KEY ("owner_profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_brands" ADD CONSTRAINT "invoice_brands_owner_org_id_organizations_id_fk" FOREIGN KEY ("owner_org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_clients" ADD CONSTRAINT "invoice_clients_owner_profile_id_profiles_id_fk" FOREIGN KEY ("owner_profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_clients" ADD CONSTRAINT "invoice_clients_owner_org_id_organizations_id_fk" FOREIGN KEY ("owner_org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_owner_profile_id_profiles_id_fk" FOREIGN KEY ("owner_profile_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_owner_org_id_organizations_id_fk" FOREIGN KEY ("owner_org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_created_by_profiles_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_client_id_invoice_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."invoice_clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_contract_document_id_documents_id_fk" FOREIGN KEY ("contract_document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_brands_profile_uq" ON "invoice_brands" USING btree ("owner_profile_id") WHERE "invoice_brands"."owner_profile_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_brands_org_uq" ON "invoice_brands" USING btree ("owner_org_id") WHERE "invoice_brands"."owner_org_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "invoice_clients_profile_idx" ON "invoice_clients" USING btree ("owner_profile_id");--> statement-breakpoint
CREATE INDEX "invoice_clients_org_idx" ON "invoice_clients" USING btree ("owner_org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_profile_number_uq" ON "invoices" USING btree ("owner_profile_id","kind","number") WHERE "invoices"."owner_profile_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_org_number_uq" ON "invoices" USING btree ("owner_org_id","kind","number") WHERE "invoices"."owner_org_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "invoices_profile_idx" ON "invoices" USING btree ("owner_profile_id","created_at");--> statement-breakpoint
CREATE INDEX "invoices_org_idx" ON "invoices" USING btree ("owner_org_id","created_at");