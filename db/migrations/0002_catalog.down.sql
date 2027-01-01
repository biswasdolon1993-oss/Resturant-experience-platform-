-- Rollback: 0002_catalog
-- Destructive: removes catalog data created after this migration.
-- Apply only when the migration is safe to reverse.

BEGIN;

DROP TABLE IF EXISTS customization_options;
DROP TABLE IF EXISTS customization_groups;
DROP TABLE IF EXISTS menu_items;
DROP TABLE IF EXISTS menu_categories;

DROP FUNCTION IF EXISTS catalog_customization_group_cardinality_trigger();
DROP FUNCTION IF EXISTS catalog_assert_customization_group_cardinality(UUID, UUID, UUID, VARCHAR);

COMMIT;
