#!/bin/bash
# Keeps the VPS disk from filling up. Runs every 15 minutes from
# /etc/cron.d/disk-guard; does nothing while the disk is below LIMIT %.
# Only touches rebuildable caches, old system logs and WhatsApp Web media.
# Install: cp scripts/disk-guard.sh /usr/local/bin/ && chmod 755 it.
set -u
LIMIT=${LIMIT:-80}
CRITICAL=${CRITICAL:-90}
MEDIA=/var/waha-files

used() { df --output=pcent / | tail -1 | tr -dc 0-9; }
log() { logger -t disk-guard "$*"; echo "$*"; }

start=$(used)
[ "$start" -lt "$LIMIT" ] && exit 0
log "disk at ${start}%, cleaning"

docker builder prune -f >/dev/null 2>&1
journalctl --vacuum-size=100M >/dev/null 2>&1

# These types up to 16 MB are copied to Supabase as they arrive, so the
# server copy is a spare. Bigger files and other types exist only here.
if [ "$(used)" -ge "$LIMIT" ]; then
  find "$MEDIA" -type f -mmin +360 -size -16000k \
    \( -name '*.jpeg' -o -name '*.jpg' -o -name '*.png' -o -name '*.webp' \
       -o -name '*.mp4' -o -name '*.oga' -o -name '*.m4a' -o -name '*.pdf' \) -delete
fi

# Last resort: a full disk stops logins and payments, so the oldest large
# files go a day early.
if [ "$(used)" -ge "$CRITICAL" ]; then
  find "$MEDIA" -type f -mmin +1440 -delete
fi

end=$(used)
log "disk now ${end}%"
[ "$end" -ge "$CRITICAL" ] && log "WARNING: still above ${CRITICAL}%, needs a person"
exit 0
