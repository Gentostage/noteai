ALTER TYPE "app"."change_kind" ADD VALUE 'widget';--> statement-breakpoint
ALTER TYPE "app"."change_kind" ADD VALUE 'template';--> statement-breakpoint
CREATE TABLE "app"."widget_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"section_id" uuid NOT NULL,
	"name" text NOT NULL,
	"root" jsonb NOT NULL,
	"style" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
-- Графики остаются теми же объектами. В журнале до этой миграции их снимки
-- имеют прежний формат, поэтому сохранены ID, версии, порядок и архив.
ALTER TABLE "app"."charts" RENAME TO "widgets";--> statement-breakpoint
ALTER TABLE "app"."widgets" RENAME CONSTRAINT "charts_pkey" TO "widgets_pkey";--> statement-breakpoint
ALTER TABLE "app"."widgets" RENAME CONSTRAINT "charts_section_id_sections_id_fk" TO "widgets_section_id_sections_id_fk";--> statement-breakpoint
ALTER TABLE "app"."widgets"
  ALTER COLUMN "position" DROP IDENTITY,
  ADD COLUMN "root" jsonb,
  ADD COLUMN "style" jsonb,
  ADD COLUMN "bindings" jsonb,
  ADD COLUMN "pinned" boolean DEFAULT false NOT NULL,
  ADD COLUMN "dismissed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "app"."widgets" SET
  "root" = jsonb_build_object('id', 'chart', 'kind', 'chart', 'slot', 'data', 'chartType', "type"),
  "style" = '{"background":"surface","pattern":"none","accent":"blue","size":"full"}'::jsonb,
  "bindings" = jsonb_build_object('data', jsonb_build_object('kind', 'query', 'query', "query"));--> statement-breakpoint
ALTER TABLE "app"."widgets"
  ALTER COLUMN "root" SET NOT NULL,
  ALTER COLUMN "style" SET NOT NULL,
  ALTER COLUMN "bindings" SET NOT NULL,
  DROP COLUMN "type",
  DROP COLUMN "query";--> statement-breakpoint
ALTER TABLE "app"."widget_templates" ADD CONSTRAINT "widget_templates_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_widget_template_name" ON "app"."widget_templates" USING btree ("section_id",lower("name")) WHERE not "app"."widget_templates"."archived";--> statement-breakpoint
CREATE INDEX "widgets_in_section" ON "app"."widgets" USING btree ("section_id","position");
