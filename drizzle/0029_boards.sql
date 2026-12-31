ALTER TABLE "app"."entries" DROP CONSTRAINT "entry_folder";--> statement-breakpoint
ALTER TABLE "app"."entries" DROP CONSTRAINT "entry_area";--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "related" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
CREATE INDEX "entry_board_related" ON "app"."entries" USING gin ("related") WHERE "app"."entries"."area" = 'boards' and not "app"."entries"."archived" and not "app"."entries"."folder";--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_board" CHECK ("app"."entries"."area" <> 'boards' or ("app"."entries"."title" ~ '[^[:space:]]'
    and "app"."entries"."label_section_id" is null and "app"."entries"."reminder_set_at" is null and ("app"."entries"."folder" or "app"."entries"."parent_id" is not null)));--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_related" CHECK (case
    when cardinality("app"."entries"."related") = 0 then true
    when "app"."entries"."area" = 'boards' and not "app"."entries"."folder" and array_ndims("app"."entries"."related") = 1 and array_lower("app"."entries"."related", 1) = 1
      then cardinality("app"."entries"."related") <= 100 and array_position("app"."entries"."related", null) is null
    else false end);--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_folder" CHECK (not "app"."entries"."folder" or ("app"."entries"."area" in ('notes', 'boards') and btrim("app"."entries"."title") <> '' and "app"."entries"."body" = ''));--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_area" CHECK ("app"."entries"."area" = 'planner' or ("app"."entries"."area" in ('notes', 'boards')
    and "app"."entries"."start_date" is null and "app"."entries"."start_at" is null and "app"."entries"."end_date" is null and "app"."entries"."end_at" is null
    and "app"."entries"."done" is null and "app"."entries"."done_at" is null and "app"."entries"."checked_lines" is null
    and "app"."entries"."expires_at" is null and "app"."entries"."cleared_at" is null));
--> statement-breakpoint
INSERT INTO app.sections (name, builtin, position, hidden_on_home)
VALUES ('Доски', 'boards', -2, true)
ON CONFLICT (builtin) DO NOTHING;
--> statement-breakpoint
INSERT INTO app.sidebar_groups (id, name) VALUES ('boards', 'Доски')
ON CONFLICT (id) DO NOTHING;
