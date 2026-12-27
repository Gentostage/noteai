UPDATE app.fields
SET computed = jsonb_build_object(
  'op', computed->'op',
  'left', jsonb_build_object('op', 'field', 'fieldId', computed->'leftFieldId'),
  'right', jsonb_build_object('op', 'field', 'fieldId', computed->'rightFieldId')
)
WHERE computed->>'op' IN ('add', 'subtract', 'multiply', 'divide')
  AND computed ?& ARRAY['leftFieldId', 'rightFieldId'];
