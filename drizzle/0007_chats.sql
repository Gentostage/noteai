CREATE TABLE "app"."chats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"section_id" uuid,
	"title" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "app"."active_rule_text";--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
-- Одна прежняя лента становится одним основным чатом. При чистой установке он не нужен.
WITH imported AS (
  INSERT INTO app.chats (title, created_at, updated_at)
  SELECT coalesce(nullif(left(trim(regexp_replace(
           (SELECT text FROM app.messages WHERE role = 'user' ORDER BY position LIMIT 1),
           '[[:space:]]+', ' ', 'g')), 80), ''), 'Основной'),
         min(created_at), max(created_at)
  FROM app.messages HAVING count(*) > 0
  RETURNING id
)
UPDATE app.messages SET chat_id = imported.id FROM imported;--> statement-breakpoint
ALTER TABLE "app"."messages" ALTER COLUMN "chat_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "open_section_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "open_main" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "needs_new_chat" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."rules" ADD COLUMN "section_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."chats" ADD CONSTRAINT "chats_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chats_by_area" ON "app"."chats" USING btree ("section_id","updated_at") WHERE not "app"."chats"."archived";--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "app"."chats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_open_section_id_sections_id_fk" FOREIGN KEY ("open_section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."rules" ADD CONSTRAINT "rules_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messages_by_chat" ON "app"."messages" USING btree ("chat_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "active_section_rule_text" ON "app"."rules" USING btree ("section_id",lower("text")) WHERE not "app"."rules"."archived" and "app"."rules"."section_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "active_rule_text" ON "app"."rules" USING btree (lower("text")) WHERE not "app"."rules"."archived" and "app"."rules"."section_id" is null;
