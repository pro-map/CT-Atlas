#!/usr/bin/env bash
# Rebuilds and redeploys the ct-atlas-mirror Cloudflare Worker (a static
# mirror of the site on a domain independent of ct-atlas.com/github.io, for
# networks that block the main domain). Run this after any push that changes
# the tracked static frontend files; the mirror workflow also invokes this script.
#
# Usage: CLOUDFLARE_API_TOKEN=... tools/deploy_mirror.sh
set -euo pipefail
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != "--prepare-only" ]; }; then
  echo "Usage: tools/deploy_mirror.sh [--prepare-only]" >&2
  exit 2
fi
# A lower asset cap (tools/compact_mirror_json.py) is for rehearsing the chunked path
# with small files, never for files that will be uploaded.
if [ -n "${CT_ATLAS_MIRROR_REHEARSAL_CAP+set}" ] && [ "${1:-}" != "--prepare-only" ]; then
  echo "CT_ATLAS_MIRROR_REHEARSAL_CAP is only for --prepare-only rehearsals" >&2
  exit 2
fi
cd "$(dirname "$0")/.."

# Rebuilds events.json from data/events/ once the store is the database, or checks
# that the two agree (docs/STORAGE_MIGRATION.md). The month files are never staged:
# the mirror serves events.json, in byte chunks once it outgrows the asset cap.
python3 events_store.py materialize

STAGING=_pages_mirror
rm -rf "$STAGING"
mkdir -p "$STAGING"

cp index.html main.html crypto.html privacy.html robots.txt ct-atlas-runtime.json \
   pdf-export.js deep-search.js deep-search.css report-illustration.js feedback.js feedback.css \
   crypto.js crypto-report.js crypto.css \
   intelligence-map.svg crypto-intelligence.svg \
   usage-admin.js usage-admin.css usage-auth-fix.js \
   workspace-ui.js workspace-ui.css sound-effects.js sound-check.html \
   tab-health.js tab-health.css tab-access.js \
   "$STAGING"/

# The map's own copies of Leaflet and its plugins: the mirror exists for networks
# that block things, so it must not depend on a third-party script host.
cp -R vendor "$STAGING/vendor"

# The Database panel, the Report Generator and Custom Intelligence run their
# selection and search in the browser with the report Worker's own code, imported
# from these files (deep-search.js and the modules it imports) at the same paths
# as on the site.
mkdir -p "$STAGING/cloudflare-worker"
cp cloudflare-worker/database-query.js cloudflare-worker/report-selection.js cloudflare-worker/deep-search.js cloudflare-worker/background-corpus.js cloudflare-worker/report-illustration.js cloudflare-worker/source-preview.js cloudflare-worker/shared.js "$STAGING/cloudflare-worker/"

# Preserve the complete fallback, using byte chunks when compaction alone cannot
# meet the 25 MiB asset cap. The Worker streams it at the same /events.json URL
# (and the derived files below at theirs).
python3 tools/compact_mirror_json.py --input events.json --output "$STAGING/events.json" --allow-chunks
cp tools/mirror-worker.mjs "$STAGING/mirror-worker.mjs"

# Lightweight map data, derived from the same source events.json (so it can never be
# older than it). Both grow with the database, so they are staged like events.json:
# byte chunks at the same URL once a file outgrows the 25 MiB asset cap. The
# publication manifest below requires all three files, so a failed build stops here.
DERIVED="$(mktemp -d)"
trap 'rm -rf "$DERIVED"' EXIT
python3 tools/build_events_lite.py --input events.json --output "$DERIVED/events-lite.json"
python3 tools/compact_mirror_json.py --input "$DERIVED/events-lite.json" --output "$STAGING/events-lite.json" --allow-chunks
python3 tools/build_events_map.py --input events.json --output "$DERIVED/events-map.json"
python3 tools/compact_mirror_json.py --input "$DERIVED/events-map.json" --output "$STAGING/events-map.json" --allow-chunks

python3 tools/daily_publication_audit.py manifest --directory "$STAGING" --output "$STAGING/publication-manifest.json"

# The pages request the 256 px logo, "CT-ATLAS-256.png", the file the logo
# workflow versions on the map (refresh-logo-only.yml). No page, Worker or
# workflow requests the 2 MB master "CT-ATLAS.png" any more, but GitHub Pages
# publishes it with the rest of the checkout, so the mirror keeps it at the same
# URL. Cloudflare Workers assets are an exact-match lookup: stage the exact names.
cp CT-ATLAS.png "$STAGING/CT-ATLAS.png"
cp CT-ATLAS-256.png "$STAGING/CT-ATLAS-256.png"

for required in tab-health.js tab-health.css \
    cloudflare-worker/database-query.js cloudflare-worker/report-selection.js cloudflare-worker/deep-search.js \
    cloudflare-worker/background-corpus.js cloudflare-worker/report-illustration.js cloudflare-worker/source-preview.js \
    cloudflare-worker/shared.js \
    vendor/leaflet-1.9.4/leaflet.js vendor/leaflet.markercluster-1.5.3/leaflet.markercluster.js \
    vendor/leaflet.heat-0.2.0/leaflet-heat.js; do
  if [ ! -s "$STAGING/$required" ]; then
    echo "Mirror is missing required asset: $required" >&2
    exit 1
  fi
done

cat > "$STAGING/wrangler.toml" <<'EOF'
name = "ct-atlas-mirror"
main = "mirror-worker.mjs"
compatibility_date = "2026-09-11"

[assets]
directory = "."
binding = "ASSETS"
run_worker_first = ["/events.json", "/events-lite.json", "/events-map.json"]
EOF

cat > "$STAGING/.assetsignore" <<'EOF'
.wrangler
wrangler.toml
.assetsignore
mirror-worker.mjs
EOF

# Fail before upload if any future asset exceeds the platform file-size limit.
python3 tools/compact_mirror_json.py --check-directory "$STAGING"

if [ "${1:-}" = "--prepare-only" ]; then
  exit 0
fi
(cd "$STAGING" && python3 ../tools/wrangler_retry.py deploy)
