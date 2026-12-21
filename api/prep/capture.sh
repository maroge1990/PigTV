#!/usr/bin/env bash
# Read-only capture of real PigTV API responses, for the restructure's contract fixtures.
#
# Signs in as the status account (POST /api/auth/login, the only non-GET request) and then makes
# GET requests only. Each body is saved raw, with a .meta.json beside it (method, path, status,
# content type, bytes, timestamp). Output goes OUTSIDE every git checkout and is never committed.
#
#   api/prep/capture.sh                       # -> ~/private/pigtv-captures/<YYYY-MM-DD>/
#   PIGTV_URL=http://host:3000 api/prep/capture.sh
#
# Credentials: PIGTV_STATUS_USER / PIGTV_STATUS_PASS from ~/.config/pigtv/status.env (or the
# environment). The token stays in a mode-600 temp file and is never printed.
#
# Deliberately NOT called (they start work on the server or touch the provider or media):
#   /api/recordings/:id/playback   (starts a remux and the scrubbing previews)
#   /api/recordings/:id/thumbnails (starts the preview sprite run)
#   playback/resolve, transcode, proxy, media.mp4, live/*, stream, download, warm, sync,
#   and every POST/PUT/DELETE apart from the sign-in.
set -euo pipefail
umask 077

ENV_FILE="${PIGTV_STATUS_ENV:-$HOME/.config/pigtv/status.env}"
[ -f "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
: "${PIGTV_STATUS_USER:?PIGTV_STATUS_USER not set (see $ENV_FILE)}"
: "${PIGTV_STATUS_PASS:?PIGTV_STATUS_PASS not set (see $ENV_FILE)}"
BASE="${PIGTV_URL:-http://192.168.1.235:3000}"
OUT="${PIGTV_CAPTURE_DIR:-$HOME/private/pigtv-captures/$(date +%F)}"
SPORT_PAGES="${PIGTV_SPORT_PAGES:-f1 nfl cricket events league/AFL league/EPL}"
NAMES_LEAGUE="${PIGTV_NAMES_LEAGUE:-AFL}"

mkdir -p "$OUT"; chmod 700 "$(dirname "$OUT")" "$OUT"
# Refuse to write inside a git work tree.
if git -C "$OUT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "refusing: $OUT is inside a git checkout" >&2; exit 1
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
HDR="$TMP/auth.hdr"

# Sign in. The body goes on stdin so the password never appears in the process list.
python3 -c 'import json,os;print(json.dumps({"username":os.environ["PIGTV_STATUS_USER"],"password":os.environ["PIGTV_STATUS_PASS"]}))' \
  | curl -sS -m 20 -o "$TMP/login.json" -w '%{http_code}' -H 'Content-Type: application/json' \
      --data-binary @- "$BASE/api/auth/login" > "$TMP/login.code"
if [ "$(cat "$TMP/login.code")" != 200 ]; then echo "sign-in failed: HTTP $(cat "$TMP/login.code")" >&2; exit 1; fi
python3 -c 'import json,sys;print("Authorization: Bearer "+json.load(open(sys.argv[1]))["token"])' "$TMP/login.json" > "$HDR"
rm -f "$TMP/login.json"

SUMMARY="$OUT/_summary.tsv"; printf 'status\tbytes\tpath\n' > "$SUMMARY"

# get <path>  -> <OUT>/<slug>.json + <slug>.meta.json
get() {
  local path="$1" slug
  slug="$(printf '%s' "${path#/api/}" | sed -e 's/[^A-Za-z0-9._-]/_/g')"
  local body="$OUT/$slug.json"
  local info
  info="$(curl -sS -m 60 -o "$body" -H @"$HDR" -H 'Accept: application/json' \
            -w '%{http_code}\t%{content_type}\t%{size_download}' "$BASE$path" || printf '000\t\t0')"
  local code ct bytes; IFS=$'\t' read -r code ct bytes <<<"$info"
  python3 - "$OUT/$slug.meta.json" "$path" "$code" "$ct" "$bytes" <<'PY'
import json, sys, datetime
f, path, code, ct, n = sys.argv[1:]
json.dump({"method": "GET", "path": path, "status": int(code), "contentType": ct or None, "bytes": int(n),
           "capturedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")}, open(f, "w"), indent=2)
PY
  printf '%s\t%s\t%s\n' "$code" "$bytes" "$path" >> "$SUMMARY"
}

get /api/info
get /api/version
get /api/auth/me
get /api/library/categories
get '/api/library/categories?all=1'
get /api/library/favourites
get /api/library/guide
get /api/library/guide/version
get '/api/library/search?q=news'
get /api/library/recent
get /api/recordings
get /api/recordings/active
get /api/recordings/scheduled
get /api/recordings/rules
get /api/settings
get /api/sports/front
get /api/sports/front/banners
get /api/sports/upcoming
get /api/sports/events
get /api/sports/pages/preferences
get /api/sports/follows
get /api/sports/catalog
get "/api/sports/names?league=$NAMES_LEAGUE"
get /api/sports/suggestions
get /api/providers/reminders
for p in $SPORT_PAGES; do get "/api/sports/pages/$p"; done

# The first two finished recordings: markers and position only (see the header for why not playback/thumbnails).
ids="$(python3 - "$OUT/recordings.json" <<'PY'
import json, sys
try: d = json.load(open(sys.argv[1]))
except Exception: d = []
rows = d if isinstance(d, list) else (d.get("recordings") or d.get("items") or [])
done = [str(r["id"]) for r in rows if isinstance(r, dict) and r.get("status") == "completed" and "id" in r]
print(" ".join(done[:2]))
PY
)"
for id in $ids; do
  get "/api/recordings/$id/markers"
  get "/api/recordings/$id/position"
done

echo "captured into $OUT"
column -t -s $'\t' "$SUMMARY" 2>/dev/null || cat "$SUMMARY"
