-- Catalog row for the notebook app (open: shown in onboarding).
-- Idempotent: a seed or a previous run may already have created it.
INSERT INTO "platform_apps" ("id", "slug", "name", "description", "access_mode", "tagline", "category", "is_active")
VALUES ('app_notebook', 'notebook', 'Notebook', 'Private pages to study, linked to each other and to what you read', 'open', 'Private pages to study', 'study', true)
ON CONFLICT ("slug") DO NOTHING;
--> statement-breakpoint
-- Whoever already has pages keeps access once the routes are gated.
INSERT INTO "user_apps" ("id", "profile_id", "app_id")
SELECT 'ua_notebook_' || d."author_id", d."author_id", pa."id"
FROM (SELECT DISTINCT doc."author_id" FROM "documents" doc
      JOIN "notebook_pages" np ON np."document_id" = doc."id") d
CROSS JOIN "platform_apps" pa
WHERE pa."slug" = 'notebook'
ON CONFLICT ("profile_id", "app_id") DO NOTHING;
