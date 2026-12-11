-- Gardens, plantings and the crops they're made of (AD371 Week 05, ADR-011).
--
-- Third normal form: every column depends on its own table's key and nothing else.
--   crops      reference data. A crop's frost tolerance belongs to the crop, not to each
--              planting of it, so it lives here once.
--   gardens    owned by a user. Ownership is stored here only; a planting's owner is its
--              garden's owner, found by the join.
--   plantings  one crop in one garden. Its journal (the free-form history) lives in
--              MongoDB, keyed by this table's id.
--
-- IDs are UUIDv7 (Postgres 18's uuidv7()): unique without coordination, so the same id
-- can be the journal's _id in MongoDB, and time-ordered, so new rows land at the end of
-- the primary-key index instead of at random pages like v4.

CREATE TABLE crops (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  name            text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 60),
  frost_tolerance text NOT NULL CHECK (frost_tolerance IN ('tender', 'half-hardy', 'hardy')),
  -- Approximate lowest air temperature the crop usually survives, for frost alerts later.
  min_temp_c      numeric(4, 1) NOT NULL CHECK (min_temp_c BETWEEN -40 AND 20)
);

CREATE TABLE gardens (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Deleting an account deletes its gardens (and, through them, the plantings).
  owner_id   uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  kind       text NOT NULL DEFAULT 'outdoor' CHECK (kind IN ('outdoor', 'indoor', 'hydroponic')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- One "Back yard" per account. Also the index for "my gardens" (owner_id is its prefix),
-- so the foreign key needs no separate index.
CREATE UNIQUE INDEX gardens_owner_name_key ON gardens (owner_id, lower(name));

CREATE TABLE plantings (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  -- A garden's plantings go with it.
  garden_id  uuid NOT NULL REFERENCES gardens (id) ON DELETE CASCADE,
  -- A crop that something is planted from can't be deleted out from under it.
  crop_id    uuid NOT NULL REFERENCES crops (id) ON DELETE RESTRICT,
  label      text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
  planted_on date NOT NULL,
  status     text NOT NULL DEFAULT 'growing'
             CHECK (status IN ('planned', 'growing', 'harvested', 'removed')),
  notes      text NOT NULL DEFAULT '' CHECK (length(notes) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Postgres doesn't index foreign keys by itself. Without these, reading a garden's
-- plantings scans the table, and deleting a garden or a crop scans it to cascade or check.
CREATE INDEX plantings_garden_id_idx ON plantings (garden_id, planted_on);
CREATE INDEX plantings_crop_id_idx ON plantings (crop_id);

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER gardens_updated_at BEFORE UPDATE ON gardens
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER plantings_updated_at BEFORE UPDATE ON plantings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Reference data. Temperatures are rough guides for alerts, not horticultural advice.
INSERT INTO crops (name, frost_tolerance, min_temp_c) VALUES
  ('Basil',        'tender',      4),
  ('Bean',         'tender',      1),
  ('Cucumber',     'tender',      2),
  ('Pepper',       'tender',      3),
  ('Squash',       'tender',      1),
  ('Tomato',       'tender',      2),
  ('Lettuce',      'half-hardy', -2),
  ('Strawberry',   'half-hardy', -3),
  ('Beet',         'half-hardy', -4),
  ('Carrot',       'hardy',      -6),
  ('Pea',          'hardy',      -4),
  ('Spinach',      'hardy',      -8),
  ('Kale',         'hardy',     -12),
  ('Garlic',       'hardy',     -18);

-- The API may read crops but not change them. (Default privileges grant ff_app
-- SELECT, INSERT, UPDATE and DELETE on every new table; crops is reference data.)
REVOKE INSERT, UPDATE, DELETE ON crops FROM ff_app;
