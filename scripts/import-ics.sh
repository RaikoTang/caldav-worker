#!/usr/bin/env bash
# Bulk-import a directory of .ics files into a caldav-worker calendar.
#
# Radicale stores one object per file on disk
# (~/.var/lib/radicale/collections/collection-root/<user>/<calendar>/*.ics),
# which maps 1:1 onto CalDAV PUTs, so migrating is just uploading each file.
#
# Usage:
#   ./scripts/import-ics.sh https://cal.example.com/c/scott/default/ scott:password /path/to/ics-dir
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo "usage: $0 <collection-url> <user:password> <directory-of-ics-files>" >&2
  exit 1
fi

URL="${1%/}/"
CREDS="$2"
DIR="$3"

shopt -s nullglob
files=("$DIR"/*.ics)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "no .ics files found in $DIR" >&2
  exit 1
fi

ok=0
skipped=0
failed=0

for f in "${files[@]}"; do
  name=$(basename "$f")
  status=$(curl -s -o /tmp/import_resp -w '%{http_code}' \
    -u "$CREDS" \
    -X PUT "$URL$name" \
    -H 'Content-Type: text/calendar; charset=utf-8' \
    --data-binary "@$f")
  case "$status" in
    201 | 204)
      ok=$((ok + 1))
      echo "ok   $name ($status)"
      ;;
    409)
      # Same UID already present under a different filename - not an error
      # worth aborting a migration over, but worth knowing about.
      skipped=$((skipped + 1))
      echo "skip $name (UID already exists elsewhere)"
      ;;
    *)
      failed=$((failed + 1))
      echo "FAIL $name ($status): $(head -c 200 /tmp/import_resp)"
      ;;
  esac
done

echo
echo "imported: $ok  skipped: $skipped  failed: $failed"
[[ $failed -eq 0 ]] || exit 1
