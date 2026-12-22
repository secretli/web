#!/usr/bin/env bash
# Checks what the browser tests can't see directly: the web image's headers,
# routing within the app and content types, as served through the stack's
# gateway. The gateway's own routing is checked in secretli/e2e.
set -euo pipefail

BASE="${1:-http://localhost:8080}"
pass() { printf 'ok    %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1" >&2; exit 1; }

headers() { curl -fsS -D - -o /dev/null "$BASE$1"; }
header() { headers "$1" | tr -d '\r' | grep -i "^$2:" | head -1 | cut -d' ' -f2-; }
status() { curl -s -o /dev/null -w '%{http_code}' "$BASE$1"; }

csp="$(header / content-security-policy)"
[ "$csp" = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" ] ||
  fail "content security policy on /: $csp"
[ "$(header / cross-origin-opener-policy)" = same-origin ] || fail "opener policy on /"
[ "$(header / x-frame-options)" = DENY ] || fail "frame options on /"
[ "$(header / x-content-type-options)" = nosniff ] || fail "nosniff on /"
[ "$(header / referrer-policy)" = no-referrer ] || fail "referrer policy on /"
[ "$(header / permissions-policy)" = "camera=(self), microphone=(), geolocation=()" ] || fail "permissions policy on /"
[ "$(header / cache-control)" = no-cache ] || fail "the index must be revalidated"
pass "security headers and revalidation on the index"

for path in /s /how /share /c /no-such-page; do
  [ "$(status "$path")" = 200 ] || fail "$path should serve the app"
  curl -fsS "$BASE$path" | grep -q '<div id="root">' || fail "$path should be the app's index"
done
pass "app routes fall back to the index, without redirects"

[ "$(header /manifest.webmanifest content-type)" = application/manifest+json ] || fail "manifest content type"
[ "$(header /manifest.webmanifest content-security-policy)" = "$csp" ] || fail "headers on the manifest"
pass "the manifest is served as a manifest"

asset="$(curl -fsS "$BASE/" | grep -o '/assets/index-[^"]*\.js' | head -1)"
[ -n "$asset" ] || fail "no script asset in the index"
[ "$(header "$asset" cache-control)" = "public, max-age=31536000, immutable" ] || fail "assets must be cached for good"
[ "$(header "$asset" content-security-policy)" = "$csp" ] || fail "headers on assets"
# The worker that encrypts is a file of its own, named only in the script; its
# own headers decide what it may load.
worker="$(curl -fsS "$BASE$asset" | grep -o '/assets/secretWork\.worker-[^"`'"'"']*\.js' | head -1)"
[ -n "$worker" ] || fail "no worker script in $asset"
case "$(header "$worker" content-type)" in
  application/javascript* | text/javascript*) ;;
  *) fail "content type of the worker: $(header "$worker" content-type)" ;;
esac
[ "$(header "$worker" content-security-policy)" = "$csp" ] || fail "headers on the worker"
[ "$(status /assets/no-such-file.js)" = 404 ] || fail "a missing asset must be a 404, not the index"
pass "hashed assets are cached for good, missing ones are 404s"

[ "$(header /sw.js cache-control)" = no-cache ] || fail "the service worker must be revalidated"
pass "the service worker is revalidated"

[ "$(status /.well-known/security.txt)" = 200 ] || fail "security.txt is missing"
[ "$(header /.well-known/security.txt content-type)" = "text/plain; charset=utf-8" ] || fail "content type of security.txt"
[ "$(header /.well-known/security.txt content-security-policy)" = "$csp" ] || fail "headers on security.txt"
security="$(curl -fsS "$BASE/.well-known/security.txt")"
# Only that the fields are there and well-formed. When it expires is no test's
# business: a build must not start to fail by date.
for field in \
  'Contact: mailto:[^ ]+@[^ ]+' \
  'Expires: [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z' \
  'Canonical: https://secretli\.app/\.well-known/security\.txt'; do
  [ "$(grep -cE "^$field\$" <<<"$security")" = 1 ] || fail "security.txt needs one line like: $field"
done
pass "security.txt is served as text with its three fields"

echo "all static checks passed against $BASE"
