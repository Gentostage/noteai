ALTER TYPE "app"."change_kind" ADD VALUE 'rule';--> statement-breakpoint
CREATE TABLE "app"."rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"text" text NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "app"."rules_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "active_rule_text" ON "app"."rules" USING btree (lower("text")) WHERE not "app"."rules"."archived";