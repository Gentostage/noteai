ALTER TYPE "app"."change_kind" ADD VALUE 'table_filter';--> statement-breakpoint
CREATE TABLE "app"."table_filters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "app"."table_filters_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"collection_id" uuid NOT NULL,
	"filter" jsonb NOT NULL,
	"group_by" uuid
);
--> statement-breakpoint
ALTER TABLE "app"."collections" ADD COLUMN "columns" jsonb;--> statement-breakpoint
ALTER TABLE "app"."options" ADD COLUMN "color" text;--> statement-breakpoint
WITH ordered AS (
	SELECT id, row_number() OVER (PARTITION BY field_id ORDER BY position, id) - 1 AS color_index
	FROM app.options
)
UPDATE app.options AS opt
SET color = (ARRAY['orange', 'blue', 'green', 'purple', 'red', 'gray'])[1 + (ordered.color_index % 6)::int]
FROM ordered WHERE opt.id = ordered.id;--> statement-breakpoint
ALTER TABLE "app"."options" ALTER COLUMN "color" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."table_filters" ADD CONSTRAINT "table_filters_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "app"."collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."table_filters" ADD CONSTRAINT "table_filters_group_by_fields_id_fk" FOREIGN KEY ("group_by") REFERENCES "app"."fields"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_table_filter_name" ON "app"."table_filters" USING btree ("collection_id",lower("name")) WHERE not "app"."table_filters"."archived";--> statement-breakpoint
ALTER TABLE "app"."options" ADD CONSTRAINT "option_color" CHECK ("app"."options"."color" in ('orange', 'blue', 'green', 'purple', 'red', 'gray'));
