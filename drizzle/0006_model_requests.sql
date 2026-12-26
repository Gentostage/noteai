CREATE TABLE "app"."model_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid NOT NULL,
	"model" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"input" integer,
	"cached" integer,
	"written" integer,
	"written_30m" integer,
	"written_12h" integer,
	"output" integer,
	"reasoning" integer,
	"pricing" jsonb,
	"cost" numeric,
	CONSTRAINT "model_request_outcome" CHECK ("app"."model_requests"."outcome" in ('pending', 'success', 'error', 'interrupted'))
);
--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."model_requests" ADD CONSTRAINT "model_requests_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_requests_message_id_idx" ON "app"."model_requests" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "journal_object_position" ON "app"."journal" USING btree (("after"->>'id'),"position");