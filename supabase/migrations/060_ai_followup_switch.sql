-- ============================================================
-- 060_ai_followup_switch
--
-- Account-wide on/off for automatic AI follow-ups (Pipelines page).
-- When off, the follow-up runner skips every deal of the account;
-- per-deal "AI Follow-up" and manual "send follow-up now" still work.
--
-- Idempotent.
-- ============================================================

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS ai_followup_enabled BOOLEAN NOT NULL DEFAULT true;
