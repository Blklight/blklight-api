-- Catalog row for the quotes & invoices app (invite-only while in beta).
-- Idempotent: a seed or a previous run may already have created it.
INSERT INTO "platform_apps" ("id", "slug", "name", "description", "access_mode", "tagline", "category", "is_active")
VALUES ('app_invoices', 'invoices', 'Invoices', 'Branded quotes and invoices, clients and pending payments', 'beta', 'Quotes and invoices with your brand', 'work', true)
ON CONFLICT ("slug") DO NOTHING;
