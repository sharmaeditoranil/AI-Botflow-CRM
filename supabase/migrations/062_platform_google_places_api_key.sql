-- 062: Add platform-wide Google Places API (New) key for GMB Position Map
-- Configured once by Super Admin so all tenants get instant live rank checks.
ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS google_places_api_key TEXT;
