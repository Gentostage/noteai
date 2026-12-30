ALTER TABLE app.entries
  ADD COLUMN pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN edited_at timestamptz,
  ADD CONSTRAINT entry_pinned CHECK (NOT pinned OR (area = 'notes' AND NOT folder AND NOT archived));
--> statement-breakpoint
ALTER TABLE app.messages ADD COLUMN targets jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
CREATE INDEX entry_notebook_recent ON app.entries (pinned, coalesce(edited_at, updated_at) DESC, id)
  WHERE area = 'notes' AND NOT folder AND NOT archived;
--> statement-breakpoint
-- При выкладке прежний сервер ещё может менять текст, переносить и удалять записи.
CREATE FUNCTION app.note_entry_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.pinned AND (NEW.area <> 'notes' OR NEW.folder OR NEW.archived) THEN
    NEW.pinned := false;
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
CREATE TRIGGER note_entry_update BEFORE UPDATE ON app.entries
  FOR EACH ROW EXECUTE FUNCTION app.note_entry_update();
