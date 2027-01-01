CREATE TABLE "app"."agent_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key_id" uuid NOT NULL,
	"key_name" text NOT NULL,
	"tool" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL,
	"response_bytes" integer NOT NULL,
	"outcome" text NOT NULL,
	"code" text,
	"reason" text,
	"collection_id" uuid,
	"group_id" uuid,
	"gap" jsonb,
	CONSTRAINT "agent_call_outcome" CHECK ("app"."agent_calls"."outcome" in ('ok', 'error', 'aborted', 'timeout')),
	CONSTRAINT "agent_call_metrics" CHECK ("app"."agent_calls"."duration_ms" >= 0 and "app"."agent_calls"."response_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD COLUMN "agent_key_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD COLUMN "agent_name" text;--> statement-breakpoint
ALTER TABLE "app"."agent_calls" ADD CONSTRAINT "agent_calls_group_id_change_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "app"."change_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_calls_started_at_id" ON "app"."agent_calls" USING btree ("started_at" DESC NULLS LAST,"id" DESC NULLS LAST);