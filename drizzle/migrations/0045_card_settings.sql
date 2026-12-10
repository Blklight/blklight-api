-- Feed card choices per document (model and look); empty fields inherit the cover.
ALTER TABLE "document_styles" ADD COLUMN "card_settings" jsonb;