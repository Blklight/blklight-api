-- Catalog row for the contracts & signatures app (open: shown in onboarding).
-- Idempotent: a seed or a previous run may already have created it.
INSERT INTO "platform_apps" ("id", "slug", "name", "description", "access_mode", "tagline", "category", "is_active")
VALUES ('app_contracts', 'contracts', 'Contracts & signatures', 'Contracts sent by link, signed and sealed', 'open', 'Contracts signed by link', 'work', true)
ON CONFLICT ("slug") DO NOTHING;
--> statement-breakpoint
-- Authors who already wrote contracts keep access once the routes are gated.
INSERT INTO "user_apps" ("id", "profile_id", "app_id")
SELECT 'ua_contracts_' || d."author_id", d."author_id", pa."id"
FROM (SELECT DISTINCT doc."author_id" FROM "documents" doc
      JOIN "document_types" dt ON dt."id" = doc."type_id"
      WHERE dt."name" = 'contract') d
CROSS JOIN "platform_apps" pa
WHERE pa."slug" = 'contracts'
ON CONFLICT ("profile_id", "app_id") DO NOTHING;
