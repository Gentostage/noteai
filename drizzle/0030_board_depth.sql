ALTER TYPE "app"."change_kind" ADD VALUE 'tag';--> statement-breakpoint
CREATE TABLE "app"."tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	CONSTRAINT "tag_name" CHECK ("app"."tags"."name" ~ '[^[:space:]]' and char_length("app"."tags"."name") <= 40),
	CONSTRAINT "tag_color" CHECK ("app"."tags"."color" in ('orange', 'blue', 'green', 'purple', 'red', 'gray'))
);
--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "tags" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "due_date" date;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "shelved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "color" text;--> statement-breakpoint
CREATE UNIQUE INDEX "active_tag_name" ON "app"."tags" USING btree (lower("name")) WHERE not "app"."tags"."archived";--> statement-breakpoint
CREATE INDEX "entry_due_date" ON "app"."entries" USING btree ("due_date") WHERE not "app"."entries"."archived" and "app"."entries"."shelved_at" is null and "app"."entries"."due_date" is not null;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_card" CHECK (("app"."entries"."area" = 'boards' and not "app"."entries"."folder") or
    ("app"."entries"."due_date" is null and "app"."entries"."shelved_at" is null and cardinality("app"."entries"."tags") = 0));--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_tags" CHECK (case
    when cardinality("app"."entries"."tags") = 0 then true
    when array_ndims("app"."entries"."tags") = 1 and array_lower("app"."entries"."tags", 1) = 1
      then cardinality("app"."entries"."tags") <= 20 and array_position("app"."entries"."tags", null) is null
    else false end);--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_column_color" CHECK ("app"."entries"."color" is null or ("app"."entries"."area" = 'boards' and "app"."entries"."folder"
    and "app"."entries"."parent_id" is not null and "app"."entries"."color" in ('orange', 'blue', 'green', 'purple', 'red', 'gray')));