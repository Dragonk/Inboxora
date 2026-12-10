-- A cached body whose cid: references could not be turned into embedded images
-- used to force a provider re-fetch on every open. The read path records that a
-- resolution was attempted and failed here, then serves the cached body instead.
-- Additive: a nullable column plus a replacement of the existing cache trigger
-- function; no row is rewritten and no existing object is dropped.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS body_cid_unresolved_at TIMESTAMPTZ;

-- Same function as 0149, plus: a new body never inherits the previous body's
-- unresolved-cid marker. The read path sets it again when the new body still
-- contains cid: references.
CREATE OR REPLACE FUNCTION track_message_body_cache() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.body_html IS NOT NULL OR NEW.body_text IS NOT NULL THEN
    IF TG_OP = 'INSERT' OR (NEW.body_html, NEW.body_text) IS DISTINCT FROM (OLD.body_html, OLD.body_text) THEN
      NEW.body_cache_refreshed_at := clock_timestamp();
      NEW.body_cache_evicted_at := NULL;
      NEW.body_cid_unresolved_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
