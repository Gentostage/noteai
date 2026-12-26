ALTER TYPE "app"."change_kind" ADD VALUE 'chart';--> statement-breakpoint
CREATE TABLE "app"."charts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"section_id" uuid NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"query" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "app"."charts_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1)
);
--> statement-breakpoint
CREATE TABLE "app"."credentials" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"password_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"window_start" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "single_user" CHECK ("app"."credentials"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "app"."messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"position" integer GENERATED ALWAYS AS IDENTITY (sequence name "app"."messages_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"client_id" text,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'processing' NOT NULL,
	"reply_to" uuid,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	CONSTRAINT "messages_position_unique" UNIQUE("position"),
	CONSTRAINT "messages_client_id_unique" UNIQUE("client_id"),
	CONSTRAINT "messages_reply_to_unique" UNIQUE("reply_to"),
	CONSTRAINT "message_pair" CHECK (("app"."messages"."role" = 'user' and "app"."messages"."client_id" is not null and "app"."messages"."reply_to" is null)
    or ("app"."messages"."role" = 'assistant' and "app"."messages"."client_id" is null and "app"."messages"."reply_to" is not null)),
	CONSTRAINT "message_status" CHECK ("app"."messages"."status" in ('processing', 'done', 'error'))
);
--> statement-breakpoint
CREATE TABLE "app"."sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD COLUMN "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "app"."change_groups_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD COLUMN "message_id" uuid;--> statement-breakpoint
ALTER TABLE "app"."charts" ADD CONSTRAINT "charts_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "messages_reply_to_messages_id_fk" FOREIGN KEY ("reply_to") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD CONSTRAINT "change_groups_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD CONSTRAINT "change_groups_position_unique" UNIQUE("position");