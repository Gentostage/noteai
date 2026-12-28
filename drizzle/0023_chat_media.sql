CREATE TABLE "app"."message_files" (
	"message_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "message_files_message_id_position_pk" PRIMARY KEY("message_id","position"),
	CONSTRAINT "message_file_position" CHECK ("app"."message_files"."position" between 0 and 4)
);
--> statement-breakpoint
CREATE TABLE "app"."photo_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"schema_version" integer NOT NULL,
	"commands" jsonb NOT NULL,
	"details" jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "photo_plans_message_id_unique" UNIQUE("message_id"),
	CONSTRAINT "photo_plan_status" CHECK ("app"."photo_plans"."status" in ('pending', 'accepted', 'declined', 'replaced', 'stale'))
);
--> statement-breakpoint
CREATE TABLE "app"."transcriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"draft_id" uuid NOT NULL,
	"section_id" uuid,
	"chat_id" uuid,
	"message_id" uuid,
	"model" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"audio_ms" integer NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"cost" numeric,
	CONSTRAINT "transcription_outcome" CHECK ("app"."transcriptions"."outcome" in ('pending', 'success', 'error', 'interrupted'))
);
--> statement-breakpoint
ALTER TABLE "app"."message_files" ADD CONSTRAINT "message_files_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."message_files" ADD CONSTRAINT "message_files_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "app"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."photo_plans" ADD CONSTRAINT "photo_plans_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."photo_plans" ADD CONSTRAINT "photo_plans_source_id_messages_id_fk" FOREIGN KEY ("source_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."transcriptions" ADD CONSTRAINT "transcriptions_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."transcriptions" ADD CONSTRAINT "transcriptions_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "app"."chats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."transcriptions" ADD CONSTRAINT "transcriptions_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_file_once" ON "app"."message_files" USING btree ("message_id","file_id");--> statement-breakpoint
CREATE INDEX "transcription_draft" ON "app"."transcriptions" USING btree ("draft_id");--> statement-breakpoint
CREATE INDEX "transcription_chat" ON "app"."transcriptions" USING btree ("chat_id");--> statement-breakpoint
CREATE INDEX "transcription_message" ON "app"."transcriptions" USING btree ("message_id");