CREATE TABLE "app"."legacy_note_folders" (
	"note_id" uuid PRIMARY KEY NOT NULL,
	"folder_id" uuid NOT NULL,
	CONSTRAINT "legacy_note_folders_folder_id_unique" UNIQUE("folder_id")
);
--> statement-breakpoint
ALTER TABLE "app"."entries" ADD COLUMN "folder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."legacy_note_folders" ADD CONSTRAINT "legacy_note_folders_note_id_entries_id_fk" FOREIGN KEY ("note_id") REFERENCES "app"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."legacy_note_folders" ADD CONSTRAINT "legacy_note_folders_folder_id_entries_id_fk" FOREIGN KEY ("folder_id") REFERENCES "app"."entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entries" ADD CONSTRAINT "entry_folder" CHECK (not "app"."entries"."folder" or ("app"."entries"."area" = 'notes' and btrim("app"."entries"."title") <> '' and "app"."entries"."body" = ''));
--> statement-breakpoint
-- Один и тот же порядок при выдаче всей панели и отдельных страниц дерева.
CREATE COLLATION app.notebook_title (provider = icu, locale = 'ru-u-kn-true');
--> statement-breakpoint
-- Сохраняем ID и версии заметок, включая удалённые ветки. Папка глубже
-- пятой становится соседкой пятой, сама заметка остаётся в своей папке.
WITH RECURSIVE parents AS MATERIALIZED (
  SELECT n.id, n.parent_id, gen_random_uuid() AS folder_id
  FROM app.entries n
  WHERE n.area = 'notes' AND EXISTS (
    SELECT 1 FROM app.entries c WHERE c.parent_id = n.id AND c.area = 'notes'
  )
), tree AS (
  SELECT p.*, NULL::uuid AS container, 1 AS depth FROM parents p
  WHERE NOT EXISTS (SELECT 1 FROM parents up WHERE up.id = p.parent_id)
  UNION ALL
  SELECT p.*, CASE WHEN up.depth < 5 THEN up.folder_id ELSE up.container END, up.depth + 1
  FROM parents p JOIN tree up ON p.parent_id = up.id
), added AS (
  INSERT INTO app.entries (id, area, folder, parent_id, title, label_section_id, archived, created_by)
  SELECT t.folder_id, 'notes', true, t.container,
    coalesce(nullif(btrim(n.title), ''), 'Без названия'), n.label_section_id, n.archived, n.created_by
  FROM tree t JOIN app.entries n ON n.id = t.id
  RETURNING id
)
INSERT INTO app.legacy_note_folders (note_id, folder_id)
SELECT t.id, t.folder_id FROM tree t JOIN added a ON a.id = t.folder_id;
--> statement-breakpoint
UPDATE app.entries n SET parent_id = coalesce(
  (SELECT f.folder_id FROM app.legacy_note_folders f WHERE f.note_id = n.id),
  (SELECT f.folder_id FROM app.legacy_note_folders f WHERE f.note_id = n.parent_id)
)
WHERE n.area = 'notes' AND NOT n.folder AND (n.parent_id IS NOT NULL OR EXISTS (
  SELECT 1 FROM app.legacy_note_folders f WHERE f.note_id = n.id
));
