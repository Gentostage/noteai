CREATE SCHEMA "app";
--> statement-breakpoint
CREATE SCHEMA "data";
--> statement-breakpoint
CREATE TYPE "app"."aggregate" AS ENUM('count', 'sum', 'avg', 'min', 'max');--> statement-breakpoint
CREATE TYPE "app"."field_type" AS ENUM('text', 'integer', 'decimal', 'money', 'boolean', 'date', 'datetime', 'choice', 'link');--> statement-breakpoint
CREATE TYPE "app"."change_kind" AS ENUM('section', 'collection', 'field', 'option', 'relation', 'record', 'edge');--> statement-breakpoint
CREATE TABLE "app"."catalog_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "singleton" CHECK ("app"."catalog_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "app"."change_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text NOT NULL,
	"source" text NOT NULL,
	"schema_version" integer NOT NULL,
	"refs" jsonb NOT NULL,
	"undo_of" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "change_groups_client_id_unique" UNIQUE("client_id"),
	CONSTRAINT "change_groups_undo_of_unique" UNIQUE("undo_of")
);
--> statement-breakpoint
CREATE TABLE "app"."collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"section_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."fields" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"collection_id" uuid NOT NULL,
	"type" "app"."field_type" NOT NULL,
	"unit" text,
	"aggregates" "app"."aggregate"[] NOT NULL,
	"target_collection_id" uuid,
	CONSTRAINT "link_target" CHECK (("app"."fields"."type" = 'link') = ("app"."fields"."target_collection_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."journal" (
	"group_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"kind" "app"."change_kind" NOT NULL,
	"parent_id" uuid,
	"before" jsonb,
	"after" jsonb NOT NULL,
	CONSTRAINT "journal_group_id_position_pk" PRIMARY KEY("group_id","position")
);
--> statement-breakpoint
CREATE TABLE "app"."options" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"field_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."relations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source_collection_id" uuid NOT NULL,
	"target_collection_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."sections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."change_groups" ADD CONSTRAINT "change_groups_undo_of_change_groups_id_fk" FOREIGN KEY ("undo_of") REFERENCES "app"."change_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."collections" ADD CONSTRAINT "collections_section_id_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "app"."sections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."fields" ADD CONSTRAINT "fields_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "app"."collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."fields" ADD CONSTRAINT "fields_target_collection_id_collections_id_fk" FOREIGN KEY ("target_collection_id") REFERENCES "app"."collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."journal" ADD CONSTRAINT "journal_group_id_change_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "app"."change_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."options" ADD CONSTRAINT "options_field_id_fields_id_fk" FOREIGN KEY ("field_id") REFERENCES "app"."fields"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."relations" ADD CONSTRAINT "relations_source_collection_id_collections_id_fk" FOREIGN KEY ("source_collection_id") REFERENCES "app"."collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."relations" ADD CONSTRAINT "relations_target_collection_id_collections_id_fk" FOREIGN KEY ("target_collection_id") REFERENCES "app"."collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "active_collection_name" ON "app"."collections" USING btree ("section_id","name") WHERE not "app"."collections"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_field_name" ON "app"."fields" USING btree ("collection_id","name") WHERE not "app"."fields"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_option_name" ON "app"."options" USING btree ("field_id","name") WHERE not "app"."options"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_relation_name" ON "app"."relations" USING btree ("source_collection_id","name") WHERE not "app"."relations"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "active_section_name" ON "app"."sections" USING btree ("name") WHERE not "app"."sections"."archived";
--> statement-breakpoint
INSERT INTO "app"."catalog_state" DEFAULT VALUES;
