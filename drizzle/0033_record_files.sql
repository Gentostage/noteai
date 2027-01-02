DO $$
DECLARE target name;
BEGIN
  FOR target IN
    SELECT c.relname
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'data' AND c.relkind = 'r' AND c.relname ~ '^t_[0-9a-f]{32}$'
      AND NOT EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'file_ids' AND NOT a.attisdropped)
    ORDER BY c.relname
  LOOP
    EXECUTE format($ddl$
      ALTER TABLE data.%I ADD COLUMN file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
        CONSTRAINT record_file_ids CHECK (
          CASE
            WHEN cardinality(file_ids) = 0 THEN true
            WHEN cardinality(file_ids) <= 20 AND array_ndims(file_ids) = 1
              THEN array_lower(file_ids, 1) = 1 AND array_position(file_ids, NULL) IS NULL
            ELSE false
          END
        )
    $ddl$, target);
  END LOOP;
END $$;
