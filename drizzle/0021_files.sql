CREATE TABLE "app"."files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "files_client_id_unique" UNIQUE("client_id"),
	CONSTRAINT "file_size" CHECK ("app"."files"."size" between 0 and 52428800),
	CONSTRAINT "file_dimensions" CHECK (("app"."files"."width" is null and "app"."files"."height" is null) or
    ("app"."files"."width" is not null and "app"."files"."width" > 0 and "app"."files"."height" is not null and "app"."files"."height" > 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "files_name_ci" ON "app"."files" USING btree (lower("name"));