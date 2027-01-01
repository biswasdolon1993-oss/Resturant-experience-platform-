-- Migration: 0002_catalog
-- Tenant/outlet-scoped menu categories, items, customization groups and options.
-- Prices are integer minor currency units. Currency identity/scale is configured separately.
-- Customization group option-count invariants are checked by deferred constraint triggers.

BEGIN;

CREATE TABLE menu_categories (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  category_id UUID NOT NULL DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  sort_order BIGINT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT menu_categories_pkey PRIMARY KEY (tenant_id, outlet_id, category_id),
  CONSTRAINT menu_categories_category_id_unique UNIQUE (category_id),
  CONSTRAINT menu_categories_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT menu_categories_name_nonblank
    CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT menu_categories_sort_order_safe_integer
    CHECK (sort_order BETWEEN 0 AND 9007199254740991)
);

CREATE INDEX menu_categories_outlet_order_idx
  ON menu_categories (tenant_id, outlet_id, active, sort_order, name, category_id);

CREATE TABLE menu_items (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  item_id UUID NOT NULL DEFAULT gen_random_uuid(),
  category_id UUID NOT NULL,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(2000) NOT NULL DEFAULT '',
  base_price_minor_units BIGINT NOT NULL,
  available BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT menu_items_pkey PRIMARY KEY (tenant_id, outlet_id, item_id),
  CONSTRAINT menu_items_item_id_unique UNIQUE (item_id),
  CONSTRAINT menu_items_outlet_fk
    FOREIGN KEY (tenant_id, outlet_id)
    REFERENCES outlets (tenant_id, outlet_id) ON DELETE RESTRICT,
  CONSTRAINT menu_items_category_fk
    FOREIGN KEY (tenant_id, outlet_id, category_id)
    REFERENCES menu_categories (tenant_id, outlet_id, category_id) ON DELETE RESTRICT,
  CONSTRAINT menu_items_name_nonblank
    CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT menu_items_description_length CHECK (length(description) <= 2000),
  CONSTRAINT menu_items_base_price_safe_integer
    CHECK (base_price_minor_units BETWEEN 0 AND 9007199254740991)
);

CREATE INDEX menu_items_category_availability_idx
  ON menu_items (tenant_id, outlet_id, category_id, available, name, item_id);

CREATE TABLE customization_groups (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  item_id UUID NOT NULL,
  group_id VARCHAR(120) NOT NULL,
  name VARCHAR(120) NOT NULL,
  required BOOLEAN NOT NULL,
  min_selections SMALLINT NOT NULL,
  max_selections SMALLINT NOT NULL,
  CONSTRAINT customization_groups_pkey
    PRIMARY KEY (tenant_id, outlet_id, item_id, group_id),
  CONSTRAINT customization_groups_item_fk
    FOREIGN KEY (tenant_id, outlet_id, item_id)
    REFERENCES menu_items (tenant_id, outlet_id, item_id) ON DELETE CASCADE,
  CONSTRAINT customization_groups_id_nonblank
    CHECK (length(btrim(group_id)) BETWEEN 1 AND 120),
  CONSTRAINT customization_groups_name_nonblank
    CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT customization_groups_selection_bounds
    CHECK (
      min_selections >= 0
      AND max_selections BETWEEN 1 AND 50
      AND min_selections <= max_selections
      AND ((required = TRUE AND min_selections >= 1)
        OR (required = FALSE AND min_selections = 0))
    )
);

CREATE TABLE customization_options (
  tenant_id UUID NOT NULL,
  outlet_id UUID NOT NULL,
  item_id UUID NOT NULL,
  group_id VARCHAR(120) NOT NULL,
  option_id VARCHAR(120) NOT NULL,
  name VARCHAR(120) NOT NULL,
  price_delta_minor_units BIGINT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  CONSTRAINT customization_options_pkey
    PRIMARY KEY (tenant_id, outlet_id, item_id, group_id, option_id),
  CONSTRAINT customization_options_group_fk
    FOREIGN KEY (tenant_id, outlet_id, item_id, group_id)
    REFERENCES customization_groups (tenant_id, outlet_id, item_id, group_id)
    ON DELETE CASCADE,
  CONSTRAINT customization_options_id_nonblank
    CHECK (length(btrim(option_id)) BETWEEN 1 AND 120),
  CONSTRAINT customization_options_name_nonblank
    CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT customization_options_price_safe_integer
    CHECK (price_delta_minor_units BETWEEN -9007199254740991 AND 9007199254740991)
);

CREATE INDEX customization_options_group_active_idx
  ON customization_options (tenant_id, outlet_id, item_id, group_id, active, option_id);

-- A group must contain at least one option, and max_selections cannot exceed
-- its option count. Deferred checks allow a group and its options to be inserted
-- or replaced within one transaction.
CREATE FUNCTION catalog_assert_customization_group_cardinality(
  p_tenant_id UUID,
  p_outlet_id UUID,
  p_item_id UUID,
  p_group_id VARCHAR
) RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  v_min SMALLINT;
  v_max SMALLINT;
  v_option_count BIGINT;
BEGIN
  SELECT min_selections, max_selections
    INTO v_min, v_max
    FROM customization_groups
   WHERE tenant_id = p_tenant_id
     AND outlet_id = p_outlet_id
     AND item_id = p_item_id
     AND group_id = p_group_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT count(*)
    INTO v_option_count
    FROM customization_options
   WHERE tenant_id = p_tenant_id
     AND outlet_id = p_outlet_id
     AND item_id = p_item_id
     AND group_id = p_group_id;

  IF v_option_count < 1 OR v_max > v_option_count OR v_min > v_option_count THEN
    RAISE EXCEPTION 'Customization group option count violates selection bounds'
      USING ERRCODE = '23514',
            CONSTRAINT = 'customization_groups_option_count_check';
  END IF;
END;
$$;

CREATE FUNCTION catalog_customization_group_cardinality_trigger()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM catalog_assert_customization_group_cardinality(
      OLD.tenant_id, OLD.outlet_id, OLD.item_id, OLD.group_id
    );
  END IF;

  IF TG_OP <> 'DELETE' THEN
    PERFORM catalog_assert_customization_group_cardinality(
      NEW.tenant_id, NEW.outlet_id, NEW.item_id, NEW.group_id
    );
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER customization_groups_option_count_constraint
AFTER INSERT OR UPDATE OR DELETE ON customization_groups
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION catalog_customization_group_cardinality_trigger();

CREATE CONSTRAINT TRIGGER customization_options_group_count_constraint
AFTER INSERT OR UPDATE OR DELETE ON customization_options
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION catalog_customization_group_cardinality_trigger();

COMMENT ON COLUMN menu_items.base_price_minor_units IS
  'Non-negative integer minor currency units. Currency code and scale are not stored in this table.';
COMMENT ON COLUMN customization_options.price_delta_minor_units IS
  'Signed integer adjustment in the same minor currency unit as the parent menu item.';

COMMIT;
