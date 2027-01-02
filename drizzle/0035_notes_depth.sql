ALTER TABLE "app"."entries" DROP CONSTRAINT "entry_card";--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "template" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entry_links" ADD COLUMN "heading_at" integer;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_template" CHECK (not "app"."entries"."template" or ("app"."entries"."area" = 'notes' and not "app"."entries"."folder" and not "app"."entries"."archived"));--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_card" CHECK (("app"."entries"."area" = 'boards' and not "app"."entries"."folder") or
    ("app"."entries"."due_date" is null and "app"."entries"."shelved_at" is null
      and (cardinality("app"."entries"."tags") = 0 or ("app"."entries"."area" = 'planner' and "app"."entries"."expires_at" is null)
        or ("app"."entries"."area" = 'notes' and not "app"."entries"."folder"))));--> statement-breakpoint
ALTER TABLE "app"."entry_links" ADD CONSTRAINT "entry_link_heading" CHECK ("app"."entry_links"."heading_at" between 1 and 298);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.note_entry_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.area <> 'notes' OR NEW.folder OR NEW.archived THEN
    IF OLD.pinned THEN
      NEW.pinned := false;
    END IF;
    IF OLD.template THEN
      NEW.template := false;
    END IF;
  END IF;

  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.body IS DISTINCT FROM OLD.body THEN
    NEW.edited_at := NEW.updated_at;
  ELSE
    NEW.edited_at := coalesce(OLD.edited_at, OLD.updated_at);
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Помечаем возможный пропуск на границе длины ссылки для разбора при запуске.
-- Записи без индекса с меткой 0018 будут разобраны целиком.
INSERT INTO app.entry_links (source_id, "at")
SELECT id, -2 FROM app.entries e
WHERE octet_length(body) > 300 AND strpos(body, '[[') > 0 AND strpos(body, E'\\|') > 0
  AND NOT EXISTS (SELECT FROM app.entry_links WHERE source_id = e.id AND "at" = -1);
