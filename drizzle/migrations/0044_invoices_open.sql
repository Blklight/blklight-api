-- Invoices leaves the invite-only beta: anyone can activate it.
UPDATE "platform_apps" SET "access_mode" = 'open' WHERE "slug" = 'invoices';
