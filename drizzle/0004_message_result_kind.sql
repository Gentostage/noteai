ALTER TABLE "app"."messages" ADD COLUMN "result_kind" text;--> statement-breakpoint
ALTER TABLE "app"."messages" ADD CONSTRAINT "message_result_kind" CHECK ("app"."messages"."result_kind" is null or (
    "app"."messages"."role" = 'assistant' and "app"."messages"."status" = 'done' and "app"."messages"."result_kind" in ('saved', 'answer', 'clarification')));