ALTER TYPE "app"."change_kind" ADD VALUE 'goal';--> statement-breakpoint
CREATE TABLE "app"."goal_targets" (
	"goal_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"amount" numeric NOT NULL,
	CONSTRAINT "goal_targets_goal_id_starts_on_pk" PRIMARY KEY("goal_id","starts_on"),
	CONSTRAINT "goal_target_nonnegative" CHECK ("app"."goal_targets"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "app"."goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "app"."goals_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"section_id" uuid NOT NULL,
	"query" jsonb NOT NULL,
	"period" jsonb NOT NULL,
	"direction" text NOT NULL,
	"currency" text,
	"unit" text,
	CONSTRAINT "goal_direction" CHECK ("app"."goals"."direction" in ('atMost', 'atLeast'))
);
--> statement-breakpoint
ALTER TABLE "app"."goal_targets" ADD CONSTRAINT "goal_targets_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "app"."goals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."goals" ADD CONSTRAINT "goals_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_goal_name" ON "app"."goals" USING btree ("section_id",lower("name")) WHERE not "app"."goals"."archived";