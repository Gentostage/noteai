ALTER TABLE "app"."entries" ADD COLUMN "area" text DEFAULT 'planner' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entries_area_sections_builtin_fk" FOREIGN KEY ("area") REFERENCES "app"."sections"("builtin") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entry_area_order" ON "app"."entries" USING btree ("area","position","id") WHERE not "app"."entries"."archived";--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_area" CHECK ("app"."entries"."area" = 'planner' or ("app"."entries"."area" = 'notes'
    and "app"."entries"."start_date" is null and "app"."entries"."start_at" is null and "app"."entries"."end_date" is null and "app"."entries"."end_at" is null
    and "app"."entries"."done" is null and "app"."entries"."done_at" is null and "app"."entries"."checked_lines" is null
    and "app"."entries"."expires_at" is null and "app"."entries"."cleared_at" is null));
--> statement-breakpoint
INSERT INTO app.sections (name, builtin, position, hidden_on_home)
VALUES ('Заметки', 'notes', -1, true)
ON CONFLICT (builtin) DO NOTHING;
--> statement-breakpoint
-- Переносится целая живая ветка. Удалённая подзапись с датой не мешает
-- переносу. При её восстановлении заново проверяется раздел родителя.
WITH RECURSIVE tree AS (
  SELECT id, id AS root_id FROM app.entries WHERE parent_id IS NULL AND NOT archived
  UNION ALL
  SELECT e.id, t.root_id FROM app.entries e JOIN tree t ON t.id = e.parent_id WHERE NOT e.archived
), eligible AS (
  SELECT t.root_id FROM tree t JOIN app.entries e ON e.id = t.id
  GROUP BY t.root_id
  HAVING bool_and(e.start_date IS NULL AND e.start_at IS NULL AND e.done IS NULL
    AND e.checked_lines IS NULL AND e.expires_at IS NULL AND e.cleared_at IS NULL)
)
UPDATE app.entries e SET area = 'notes'
FROM tree JOIN eligible USING (root_id) WHERE e.id = tree.id;
