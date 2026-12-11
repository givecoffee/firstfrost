-- Garden locations for the nightly-low forecast (AD371 Week 07, ADR-013).
--
-- One decimal place only, about 11 km: enough for a frost forecast, too coarse to say where
-- anyone lives. numeric(3,1) and numeric(4,1) round anything finer on the way in, so even a
-- client that skips the API's own rounding can't store a street address. Both or neither.

ALTER TABLE gardens
  ADD COLUMN lat numeric(3, 1) CHECK (lat BETWEEN -90 AND 90),
  ADD COLUMN lon numeric(4, 1) CHECK (lon BETWEEN -180 AND 180),
  ADD CONSTRAINT gardens_location_pair CHECK ((lat IS NULL) = (lon IS NULL));
