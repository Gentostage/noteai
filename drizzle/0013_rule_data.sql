ALTER TABLE app.rules RENAME TO notes;
--> statement-breakpoint
ALTER TABLE app.notes RENAME CONSTRAINT rules_pkey TO notes_pkey;
--> statement-breakpoint
ALTER TABLE app.notes RENAME CONSTRAINT rules_section_id_sections_id_fk TO notes_section_id_sections_id_fk;
--> statement-breakpoint
ALTER SEQUENCE app.rules_position_seq RENAME TO notes_position_seq;
--> statement-breakpoint
DROP INDEX app.active_rule_text;
--> statement-breakpoint
DROP INDEX app.active_section_rule_text;
--> statement-breakpoint
CREATE TABLE "app"."rule_suggestions" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"section_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "rule_suggestion_status" CHECK ("app"."rule_suggestions"."status" in ('pending', 'accepted', 'declined'))
);
--> statement-breakpoint
ALTER TABLE "app"."notes" ADD COLUMN "title" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."notes" ADD COLUMN "enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."notes" ADD COLUMN "created_by" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."rule_suggestions" ADD CONSTRAINT "rule_suggestions_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."rule_suggestions" ADD CONSTRAINT "rule_suggestions_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE app.notes r
SET title = coalesce(nullif(rtrim(left(btrim(regexp_replace(r.text, '[[:space:]]+', ' ', 'g')), 100)), ''), 'Заметка'),
    created_by = CASE WHEN EXISTS (
      SELECT 1 FROM app.journal j
      JOIN app.change_groups g ON g.id = j.group_id
      WHERE j.kind = 'rule' AND j.before IS NULL AND j.after->>'id' = r.id::text AND g.message_id IS NOT NULL
    ) THEN 'ai' ELSE 'user' END;
--> statement-breakpoint
-- У старых правил могут совпасть сокращённые названия. Дополняем каждое повторное название свободным номером в его области.
DO $$
DECLARE
  duplicate record;
  suffix_number integer;
  suffix text;
  candidate text;
BEGIN
  FOR duplicate IN
    SELECT id, section_id, title FROM (
      SELECT id, section_id, title, row_number() OVER (
        PARTITION BY section_id, lower(regexp_replace(title, '[[:space:]]+', '', 'g')) ORDER BY position, id
      ) AS occurrence
      FROM app.notes WHERE NOT archived
    ) ranked WHERE occurrence > 1
  LOOP
    suffix_number := 2;
    LOOP
      suffix := ' (' || suffix_number || ')';
      candidate := rtrim(left(duplicate.title, 100 - length(suffix))) || suffix;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM app.notes r WHERE NOT r.archived AND r.section_id IS NOT DISTINCT FROM duplicate.section_id
          AND lower(regexp_replace(r.title, '[[:space:]]+', '', 'g')) = lower(regexp_replace(candidate, '[[:space:]]+', '', 'g'))
      );
      suffix_number := suffix_number + 1;
    END LOOP;
    UPDATE app.notes SET title = candidate WHERE id = duplicate.id;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX "active_note_title" ON "app"."notes" USING btree (lower(regexp_replace("title", '[[:space:]]+', '', 'g'))) WHERE not "app"."notes"."archived" and "app"."notes"."section_id" is null and "app"."notes"."title" <> '';--> statement-breakpoint
CREATE UNIQUE INDEX "active_section_note_title" ON "app"."notes" USING btree ("section_id",lower(regexp_replace("title", '[[:space:]]+', '', 'g'))) WHERE not "app"."notes"."archived" and "app"."notes"."section_id" is not null and "app"."notes"."title" <> '';--> statement-breakpoint
ALTER TABLE "app"."notes" ADD CONSTRAINT "note_created_by" CHECK ("app"."notes"."created_by" in ('user', 'ai'));
--> statement-breakpoint
CREATE TABLE "app"."note_edit_requests" (
	"client_id" text PRIMARY KEY NOT NULL,
	"edit_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"version" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."note_edit_requests" ADD CONSTRAINT "note_edit_requests_group_id_change_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "app"."change_groups"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "note_requests_by_edit" ON "app"."note_edit_requests" USING btree ("edit_id");
--> statement-breakpoint
CREATE INDEX "active_note_search" ON "app"."notes" USING gin (to_tsvector('russian'::regconfig, "title" || ' ' || "text")) WHERE not "app"."notes"."archived";
