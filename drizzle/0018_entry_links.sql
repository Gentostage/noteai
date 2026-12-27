CREATE TABLE "app"."entry_links" (
	"source_id" uuid NOT NULL,
	"at" integer NOT NULL,
	"target_id" uuid,
	CONSTRAINT "entry_links_source_id_at_pk" PRIMARY KEY("source_id","at")
);
--> statement-breakpoint
ALTER TABLE "app"."entry_links" ADD CONSTRAINT "entry_links_source_id_entries_id_fk" FOREIGN KEY ("source_id") REFERENCES "app"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_links" ADD CONSTRAINT "entry_links_target_id_entries_id_fk" FOREIGN KEY ("target_id") REFERENCES "app"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entry_links_target" ON "app"."entry_links" USING btree ("target_id");
--> statement-breakpoint
-- Старый текст разберёт Markdown-парсер при первом старте.
INSERT INTO app.entry_links (source_id, "at") SELECT id, -1 FROM app.entries WHERE strpos(body, '[[') > 0;
