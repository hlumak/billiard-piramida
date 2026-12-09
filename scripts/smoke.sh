#!/usr/bin/env bash
# Asks a running stack for the things a visitor would get, and fails if any
# is missing: the API with its database, a server-rendered page in each
# language, a hashed asset. CI runs it against the images it has just built,
# before publishing them; the unit tests never start those.
#   scripts/smoke.sh [base url, default http://127.0.0.1:8080]
set -euo pipefail

base=${1:-http://127.0.0.1:8080}

fail() {
  echo "smoke: $*" >&2
  exit 1
}

get() { curl -fsS --max-time 20 "$base$1"; }

[[ $(get /health/ready) == *ready* ]] || fail "/health/ready: the API cannot reach its database"

for path in / /uk/ /en/; do
  page=$(get "$path") || fail "$path did not answer"
  # Rendered on the server, in full: a heading, and the scripts that take over
  [[ $page == *'<h1'* ]] || fail "$path has no <h1>"
  [[ $page == *'/assets/'* ]] || fail "$path links no built asset"
done

asset=$(get / | grep -o '/assets/[A-Za-z0-9_.-]*\.js' | head -n 1)
[[ -n $asset ]] || fail "no script found on the home page"
get "$asset" >/dev/null || fail "$asset is linked but not served"

[[ $(get /api/tables) == \[* ]] || fail "/api/tables is not a list"
get /robots.txt >/dev/null || fail "/robots.txt did not answer"

echo "smoke: ok ($base)"
