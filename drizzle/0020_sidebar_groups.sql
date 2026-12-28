CREATE TABLE "app"."sidebar_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"client_id" text
);
--> statement-breakpoint
INSERT INTO app.sidebar_groups (id, name) VALUES ('tables', 'Таблицы'), ('notes', 'Заметки');
