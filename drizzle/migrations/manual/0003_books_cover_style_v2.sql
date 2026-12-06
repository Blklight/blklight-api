-- Cover styles saved before covers had a mode (palette + garamond/crimson/mono)
-- become the new shape: an image cover keeps its treatment, a plain one keeps
-- its cloth colour as a hex. Idempotent: rows already holding "mode" are left alone.
-- A legacy mono cover also set the book's text face, so that moves to books.face first.
UPDATE books
SET face = 'mono'
WHERE cover_style->>'face' = 'mono' AND NOT (cover_style ? 'mode');

UPDATE books
SET cover_style = CASE
  WHEN cover_image_url IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
    'mode', 'image',
    'layout', cover_style->'layout',
    'align', cover_style->'align',
    'shade', cover_style->'shade',
    'filter', cover_style->'filter',
    'focus', cover_style->'focus',
    'face', CASE WHEN cover_style->>'face' = 'mono' THEN 'mono' WHEN cover_style ? 'face' THEN 'serif' END
  ))
  ELSE jsonb_strip_nulls(jsonb_build_object(
    'mode', 'plain',
    'background', CASE cover_style->>'palette'
      WHEN 'ink' THEN '#1b1f2a'
      WHEN 'forest' THEN '#1f3a2a'
      WHEN 'ochre' THEN '#c2902f'
      WHEN 'paper' THEN '#ede8dc'
      ELSE '#4a2522'
    END,
    'face', CASE WHEN cover_style->>'face' = 'mono' THEN 'mono' WHEN cover_style ? 'face' THEN 'serif' END
  ))
END
WHERE cover_style IS NOT NULL AND NOT (cover_style ? 'mode');
