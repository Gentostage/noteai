CREATE TABLE "app"."proposal_deliveries" (
	"proposal_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"message_id" uuid,
	"error" text,
	CONSTRAINT "proposal_deliveries_proposal_id_section_id_pk" PRIMARY KEY("proposal_id","section_id"),
	CONSTRAINT "proposal_deliveries_message_id_unique" UNIQUE("message_id"),
	CONSTRAINT "delivery_result" CHECK (("app"."proposal_deliveries"."message_id" is null) <> ("app"."proposal_deliveries"."error" is null))
);
--> statement-breakpoint
ALTER TABLE "app"."messages" ADD COLUMN "transitions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."proposal_deliveries" ADD CONSTRAINT "proposal_deliveries_proposal_id_messages_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."proposal_deliveries" ADD CONSTRAINT "proposal_deliveries_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."proposal_deliveries" ADD CONSTRAINT "proposal_deliveries_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "app"."messages"("id") ON DELETE no action ON UPDATE no action;