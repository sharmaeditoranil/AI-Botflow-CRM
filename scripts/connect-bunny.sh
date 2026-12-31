#!/bin/bash
# Connects chat photos/videos/files to Bunny.net. Run on the server:
#   bash /root/wacrm/scripts/connect-bunny.sh
# Tests the details with a small file first and saves nothing if that fails.
set -u
cd "$(dirname "$0")/.." || exit 1
ENV_FILE=.env.local

read -rp "Storage Zone name: " ZONE
read -rsp "Storage Zone password (stays hidden): " PASS; echo
read -rp "Storage hostname [sg.storage.bunnycdn.com]: " HOST
read -rp "Pull Zone address (example: myzone.b-cdn.net): " CDN
HOST=${HOST:-sg.storage.bunnycdn.com}
CDN=${CDN#https://}; CDN=${CDN%/}
if [ -z "$ZONE" ] || [ -z "$PASS" ] || [ -z "$CDN" ]; then echo "Name, password and address are all needed. Nothing changed."; exit 1; fi

# The password goes to curl through stdin so it never shows in `ps`.
api() { printf 'header = "AccessKey: %s"\n' "$PASS" | curl -sS -m 30 -K - "$@"; }
NAME="connection-test-$(date +%s).txt"
code=$(api -o /dev/null -w '%{http_code}' -X PUT -H 'Content-Type: text/plain' --data-binary 'ok' "https://$HOST/$ZONE/$NAME")
if [ "$code" != 201 ]; then echo "Bunny refused the upload (code $code). Check name, password and hostname. Nothing changed."; exit 1; fi
sleep 2
seen=$(curl -sS -m 30 "https://$CDN/$NAME")
api -o /dev/null -X DELETE "https://$HOST/$ZONE/$NAME"
if [ "$seen" != ok ]; then echo "Upload works, but https://$CDN does not show the file. Link the Pull Zone to this Storage Zone. Nothing changed."; exit 1; fi

cp -p "$ENV_FILE" "$ENV_FILE.before-bunny" && chmod 600 "$ENV_FILE.before-bunny"
sed -i '/^BUNNY_/d' "$ENV_FILE"
[ -n "$(tail -c1 "$ENV_FILE")" ] && echo >> "$ENV_FILE"
printf "BUNNY_STORAGE_ZONE='%s'\nBUNNY_STORAGE_PASSWORD='%s'\nBUNNY_STORAGE_HOST='%s'\nBUNNY_CDN_URL='https://%s'\n" "$ZONE" "$PASS" "$HOST" "$CDN" >> "$ENV_FILE"
docker compose --env-file "$ENV_FILE" up -d && echo "Done. New photos, videos and files now go to Bunny.net."
