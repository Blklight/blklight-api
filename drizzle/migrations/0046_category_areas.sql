-- Category areas. The seed meant the roots (technology, science, ...) to be
-- parents but left parent_id as ''. Near-duplicates are merged first: their
-- documents, books and trails move to the category that stays.
UPDATE "categories" SET "parent_id" = NULL WHERE "parent_id" = '';
--> statement-breakpoint
CREATE TEMP TABLE "category_merge" ("from_slug" text, "to_slug" text);
--> statement-breakpoint
INSERT INTO "category_merge" VALUES
  ('adult-content', 'adult'),
  ('adult-fiction', 'adult'),
  ('gaming-esports', 'games-game-development'),
  ('manga', 'anime'),
  ('food-culture', 'food-gastronomy'),
  ('books-reading', 'literature-writing'),
  ('recycling-conscious-consumption', 'sustainability'),
  ('biodiversity', 'environment'),
  ('destinations', 'travel-tips'),
  ('digital-nomadism', 'travel-tips'),
  ('local-culture', 'travel-culture');
--> statement-breakpoint
UPDATE "document_categories" dc SET "category_id" = t."id"
FROM "category_merge" m
JOIN "categories" f ON f."slug" = m."from_slug"
JOIN "categories" t ON t."slug" = m."to_slug"
WHERE dc."category_id" = f."id";
--> statement-breakpoint
UPDATE "book_category" b SET "category_id" = t."id"
FROM "category_merge" m
JOIN "categories" f ON f."slug" = m."from_slug"
JOIN "categories" t ON t."slug" = m."to_slug"
WHERE b."category_id" = f."id";
--> statement-breakpoint
UPDATE "trail_categories" tr SET "category_id" = t."id"
FROM "category_merge" m
JOIN "categories" f ON f."slug" = m."from_slug"
JOIN "categories" t ON t."slug" = m."to_slug"
WHERE tr."category_id" = f."id";
--> statement-breakpoint
DELETE FROM "categories" WHERE "slug" IN (SELECT "from_slug" FROM "category_merge")
  AND EXISTS (SELECT 1 FROM "categories" t JOIN "category_merge" m ON t."slug" = m."to_slug" WHERE m."from_slug" = "categories"."slug");
--> statement-breakpoint
DROP TABLE "category_merge";
--> statement-breakpoint
UPDATE "categories" SET "name" = 'Anime & Manga' WHERE "slug" = 'anime';
--> statement-breakpoint
UPDATE "categories" SET "name" = 'Games' WHERE "slug" = 'games-game-development';
--> statement-breakpoint
UPDATE "categories" c SET "parent_id" = p."id"
FROM (VALUES
  ('technology', 'web-development'),
  ('technology', 'mobile'),
  ('technology', 'ai-ml'),
  ('technology', 'devops-cloud'),
  ('technology', 'security-cybersecurity'),
  ('technology', 'data-science-analytics'),
  ('entertainment', 'games-game-development'),
  ('technology', 'blockchain-web3'),
  ('technology', 'embedded-systems-iot'),
  ('technology', 'software-architecture'),
  ('technology', 'open-source'),
  ('technology', 'hardware-electronics'),
  ('science', 'physics'),
  ('science', 'chemistry'),
  ('science', 'biology-genetics'),
  ('science', 'astronomy-astrophysics'),
  ('science', 'mathematics'),
  ('science', 'neuroscience'),
  ('science', 'environmental-science'),
  ('science', 'materials-science'),
  ('art-design', 'graphic-design'),
  ('art-design', 'digital-illustration'),
  ('art-design', 'photography'),
  ('art-design', 'ui-ux-design'),
  ('art-design', 'motion-video'),
  ('art-design', 'architecture-urban-planning'),
  ('art-design', 'fashion-style'),
  ('art-design', 'generative-art-nft'),
  ('business', 'entrepreneurship'),
  ('business', 'marketing-growth'),
  ('business', 'finance-investments'),
  ('business', 'management-leadership'),
  ('business', 'product-ux-research'),
  ('business', 'sales-crm'),
  ('business', 'startups-innovation'),
  ('health', 'mental-health'),
  ('health', 'nutrition-food'),
  ('health', 'fitness-sports'),
  ('health', 'medicine-diagnosis'),
  ('health', 'wellness-mindfulness'),
  ('health', 'digital-health'),
  ('education', 'teaching-methodologies'),
  ('education', 'educational-technology'),
  ('education', 'career-development'),
  ('education', 'languages'),
  ('education', 'early-childhood-education'),
  ('education', 'higher-education'),
  ('humanities', 'history'),
  ('humanities', 'philosophy'),
  ('humanities', 'literature-writing'),
  ('humanities', 'sociology-politics'),
  ('humanities', 'psychology'),
  ('humanities', 'anthropology'),
  ('humanities', 'law-justice'),
  ('humanities', 'economics-society'),
  ('entertainment', 'anime'),
  ('entertainment', 'movies-tv-shows'),
  ('entertainment', 'music-audio'),
  ('entertainment', 'comics-graphic-novels'),
  ('entertainment', 'podcasts'),
  ('food-gastronomy', 'recipes'),
  ('food-gastronomy', 'international-cuisine'),
  ('food-gastronomy', 'drinks-mixology'),
  ('travel-culture', 'travel-tips'),
  ('sustainability', 'environment'),
  ('sustainability', 'renewable-energy'),
  ('sustainability', 'agriculture-permaculture')
) AS v("parent_slug", "child_slug")
JOIN "categories" p ON p."slug" = v."parent_slug"
WHERE c."slug" = v."child_slug";
