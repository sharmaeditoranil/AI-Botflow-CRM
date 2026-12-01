-- ============================================================
-- 061: High-Impact Performance Indexes & Zero-Lock Broadcast Counts
--
-- Fixes two primary causes of DB slowness / statement timeouts (57014)
-- during large broadcasts:
--   1. Replaces the O(N) COUNT(*) broadcast_recipients aggregate trigger
--      with an O(1) incremental delta trigger so 10,000+ Meta delivery
--      webhooks never lock or time out the broadcasts table.
--   2. Adds composite indexes for Inbox conversation sorting, unread
--      lookups, chat message pagination, broadcast reply matching, and
--      pipeline deal sorting.
--
-- Safe & idempotent: can be run multiple times in Supabase SQL Editor.
-- ============================================================

-- 1) O(1) incremental broadcast count trigger (eliminates COUNT(*) table scans)
CREATE OR REPLACE FUNCTION public.broadcast_recipient_aggregate_trigger()
RETURNS TRIGGER AS $$
DECLARE
  d_sent      INTEGER := 0;
  d_delivered INTEGER := 0;
  d_read      INTEGER := 0;
  d_replied   INTEGER := 0;
  d_failed    INTEGER := 0;
  target_bid  UUID;
BEGIN
  IF TG_OP = 'INSERT' THEN
    target_bid := NEW.broadcast_id;
    IF NEW.status IN ('sent', 'delivered', 'read', 'replied') THEN d_sent := 1; END IF;
    IF NEW.status IN ('delivered', 'read', 'replied')         THEN d_delivered := 1; END IF;
    IF NEW.status IN ('read', 'replied')                      THEN d_read := 1; END IF;
    IF NEW.status = 'replied'                                 THEN d_replied := 1; END IF;
    IF NEW.status = 'failed'                                  THEN d_failed := 1; END IF;

  ELSIF TG_OP = 'DELETE' THEN
    target_bid := OLD.broadcast_id;
    IF OLD.status IN ('sent', 'delivered', 'read', 'replied') THEN d_sent := -1; END IF;
    IF OLD.status IN ('delivered', 'read', 'replied')         THEN d_delivered := -1; END IF;
    IF OLD.status IN ('read', 'replied')                      THEN d_read := -1; END IF;
    IF OLD.status = 'replied'                                 THEN d_replied := -1; END IF;
    IF OLD.status = 'failed'                                  THEN d_failed := -1; END IF;

  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.status IS NOT DISTINCT FROM NEW.status THEN
      RETURN NEW;
    END IF;
    target_bid := NEW.broadcast_id;

    -- Subtract old status contribution
    IF OLD.status IN ('sent', 'delivered', 'read', 'replied') THEN d_sent := d_sent - 1; END IF;
    IF OLD.status IN ('delivered', 'read', 'replied')         THEN d_delivered := d_delivered - 1; END IF;
    IF OLD.status IN ('read', 'replied')                      THEN d_read := d_read - 1; END IF;
    IF OLD.status = 'replied'                                 THEN d_replied := d_replied - 1; END IF;
    IF OLD.status = 'failed'                                  THEN d_failed := d_failed - 1; END IF;

    -- Add new status contribution
    IF NEW.status IN ('sent', 'delivered', 'read', 'replied') THEN d_sent := d_sent + 1; END IF;
    IF NEW.status IN ('delivered', 'read', 'replied')         THEN d_delivered := d_delivered + 1; END IF;
    IF NEW.status IN ('read', 'replied')                      THEN d_read := d_read + 1; END IF;
    IF NEW.status = 'replied'                                 THEN d_replied := d_replied + 1; END IF;
    IF NEW.status = 'failed'                                  THEN d_failed := d_failed + 1; END IF;
  END IF;

  IF d_sent <> 0 OR d_delivered <> 0 OR d_read <> 0 OR d_replied <> 0 OR d_failed <> 0 THEN
    UPDATE broadcasts
    SET
      sent_count      = GREATEST(0, COALESCE(sent_count, 0) + d_sent),
      delivered_count = GREATEST(0, COALESCE(delivered_count, 0) + d_delivered),
      read_count      = GREATEST(0, COALESCE(read_count, 0) + d_read),
      replied_count   = GREATEST(0, COALESCE(replied_count, 0) + d_replied),
      failed_count    = GREATEST(0, COALESCE(failed_count, 0) + d_failed),
      updated_at      = NOW()
    WHERE id = target_bid;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS broadcast_recipients_aggregate ON broadcast_recipients;
CREATE TRIGGER broadcast_recipients_aggregate
AFTER INSERT OR UPDATE OR DELETE ON broadcast_recipients
FOR EACH ROW EXECUTE FUNCTION public.broadcast_recipient_aggregate_trigger();

-- 2) Composite indexes for sub-50ms Inbox, Chat Thread, Unread Badge, Webhook & Pipeline queries
CREATE INDEX IF NOT EXISTS idx_conversations_account_last_msg
  ON conversations (account_id, last_message_at DESC NULLS LAST, id DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_account_unread_partial
  ON conversations (account_id, last_message_at DESC NULLS LAST)
  WHERE unread_count > 0;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_desc
  ON messages (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_message_id_nonnull
  ON messages (message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_contact_status_created
  ON broadcast_recipients (contact_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_contacts_account_phone
  ON contacts (account_id, phone);

CREATE INDEX IF NOT EXISTS idx_deals_pipeline_updated_created
  ON deals (pipeline_id, updated_at DESC NULLS LAST, created_at DESC);
