DROP INDEX "app"."active_collection_name";--> statement-breakpoint
DROP INDEX "app"."active_field_name";--> statement-breakpoint
DROP INDEX "app"."active_option_name";--> statement-breakpoint
DROP INDEX "app"."active_relation_name";--> statement-breakpoint
DROP INDEX "app"."active_section_name";--> statement-breakpoint
ALTER TABLE "app"."collections" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."collections_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."collections" ADD COLUMN "title_field_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."fields" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."fields_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."options" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."options_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."relations" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."relations_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."sections" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."sections_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."collections" ADD CONSTRAINT "collections_title_field_id_fields_id_fk" FOREIGN KEY ("title_field_id") REFERENCES "app"."fields"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_collection_name" ON "app"."collections" USING btree ("section_id",lower("name")) WHERE not "app"."collections"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_field_name" ON "app"."fields" USING btree ("collection_id",lower("name")) WHERE not "app"."fields"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_option_name" ON "app"."options" USING btree ("field_id",lower("name")) WHERE not "app"."options"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_relation_name" ON "app"."relations" USING btree ("source_collection_id",lower("name")) WHERE not "app"."relations"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_section_name" ON "app"."sections" USING btree (lower("name")) WHERE not "app"."sections"."archived";
--> statement-breakpoint
DO $migration$
DECLARE
  collection_id uuid;
BEGIN
  FOR collection_id IN SELECT id FROM app.collections LOOP
    EXECUTE format(
      'ALTER TABLE data.%I ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                            ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp()',
      't_' || replace(collection_id::text, '-', '')
    );
  END LOOP;
END
$migration$;
