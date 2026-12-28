CREATE TABLE "app"."entry_reminders" (
	"entry_id" uuid NOT NULL,
	"reminder_version" integer NOT NULL,
	"handled_at" timestamp with time zone NOT NULL,
	"snoozed_until" timestamp with time zone,
	CONSTRAINT "entry_reminders_entry_id_reminder_version_pk" PRIMARY KEY("entry_id","reminder_version"),
	CONSTRAINT "reminder_snooze" CHECK ("app"."entry_reminders"."snoozed_until" > "app"."entry_reminders"."handled_at")
);
--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "reminder" text;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "reminder_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "reminder_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."entry_reminders" ADD CONSTRAINT "entry_reminders_entry_id_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "app"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_reminder" CHECK ("app"."entries"."reminder" is null or ("app"."entries"."area" = 'planner' and (
    "app"."entries"."reminder" = 'off'
    or ("app"."entries"."start_date" is not null and "app"."entries"."reminder" in ('morning', 'eve'))
    or ("app"."entries"."start_at" is not null and "app"."entries"."reminder" in ('start', '5m', '15m', '30m', '1h', '1d')))));
--> statement-breakpoint
-- Срок зависит от часового пояса приложения, которого миграция не знает.
-- У прежних записей reminder_set_at остаётся null. Пропущенный срок не переносим на начало.
insert into app.entry_reminders (entry_id, reminder_version, handled_at)
select id, reminder_version, now() from app.entries
where area = 'planner' and (start_date is not null or start_at is not null);
