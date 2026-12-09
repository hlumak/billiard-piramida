#!/usr/bin/env bash
# nginx trusts X-Forwarded-For only from Cloudflare's addresses, listed by
# hand in nginx/default.conf. When Cloudflare adds a range, visitors arriving
# through it all look like one address (one rate-limit bucket, one socket
# cap); this compares the list with the one Cloudflare publishes.
set -euo pipefail

cd "$(dirname "$0")/.."

published=$(
  {
    curl -fsS --max-time 20 https://www.cloudflare.com/ips-v4
    echo
    curl -fsS --max-time 20 https://www.cloudflare.com/ips-v6
    echo
  } | tr -d '\r' | grep -E '^[0-9a-fA-F:.]+/[0-9]+$' | sort
)
[[ $(wc -l <<<"$published") -ge 10 ]] || {
  echo "could not read Cloudflare's list" >&2
  exit 2
}

# Loopback and the private ranges are this server's own hops, not Cloudflare's
trusted=$(
  sed -n 's/^ *set_real_ip_from \(.*\);$/\1/p' nginx/default.conf |
    grep -Ev '^(127\.0\.0\.1|::1|10\.0\.0\.0/8|172\.16\.0\.0/12|192\.168\.0\.0/16)$' | sort
)

if [[ $published == "$trusted" ]]; then
  echo "nginx/default.conf matches Cloudflare's list ($(wc -l <<<"$trusted") ranges)"
  exit 0
fi

echo "nginx/default.conf is out of date. Missing (<) and no longer published (>):" >&2
diff <(echo "$published") <(echo "$trusted") | grep -E '^[<>]' >&2
exit 1
