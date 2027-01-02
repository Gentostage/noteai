ALTER TABLE "app"."entries" DROP CONSTRAINT "entry_card";--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "important" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_important" CHECK (not "app"."entries"."important" or ("app"."entries"."area" = 'planner' and "app"."entries"."expires_at" is null));--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_card" CHECK (("app"."entries"."area" = 'boards' and not "app"."entries"."folder") or
    ("app"."entries"."due_date" is null and "app"."entries"."shelved_at" is null
      and (cardinality("app"."entries"."tags") = 0 or ("app"."entries"."area" = 'planner' and "app"."entries"."expires_at" is null))));