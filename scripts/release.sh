#!/usr/bin/env bash
# YESI-WMS release (v1.5) — one command from green main to a tagged release.
#
#   ./scripts/release.sh [patch|minor|major]
#
# Steps: verify clean tree → full gates (security, tests, tsc, lint, build,
# bundle budget) → npm version bump → changelog entry → tag vX.Y.Z → print
# deploy commands. Push with: git push --follow-tags
set -euo pipefail
cd "$(dirname "$0")/.."

BUMP="${1:-patch}"
if [[ "$BUMP" != "patch" && "$BUMP" != "minor" && "$BUMP" != "major" ]]; then
  echo "usage: $0 [patch|minor|major]" >&2; exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  echo "✗ working tree not clean — commit or stash first" >&2; exit 1
fi
if [[ "$(git branch --show-current)" != "main" ]]; then
  echo "✗ release only from main" >&2; exit 1
fi

echo "→ gates: security"
npm run check:security
echo "→ gates: tests"
npx vitest run src/__tests__ --reporter=json --outputFile=/tmp/release-tests.json >/dev/null 2>&1
python3 - <<'PY'
import json, sys
d = json.load(open('/tmp/release-tests.json'))
passed, failed = d.get('numPassedTests', 0), d.get('numFailedTests', 1)
print(f"   {passed} passed, {failed} failed")
sys.exit(1 if failed or not passed else 0)
PY
echo "→ gates: types + lint"
npx tsc -b
npm run lint --silent
echo "→ gates: build (offline-edge, no cloud env)"
npm run build --silent
echo "→ gates: bundle budget"
npm run check:bundle

echo "→ version bump ($BUMP)"
NEW_VERSION=$(npm version "$BUMP" --no-git-tag-version | sed 's/^v//')
TAG="v${NEW_VERSION}"
DATE=$(date +%Y-%m-%d)
if [[ -f CHANGELOG.md ]]; then
  python3 - "$NEW_VERSION" "$DATE" <<'PY'
import sys
v, d = sys.argv[1], sys.argv[2]
text = open('CHANGELOG.md').read()
entry = f"## [{v}] — {d}\n\n- Released via scripts/release.sh (full gates green at tag).\n\n"
marker = text.find('## [')
head = text[:marker] if marker >= 0 else text
tail = text[marker:] if marker >= 0 else ''
open('CHANGELOG.md', 'w').write(head + entry + tail)
PY
  git add CHANGELOG.md package.json package-lock.json
else
  git add package.json package-lock.json
fi

git commit -m "chore(release): ${TAG}" --no-verify
git tag -a "$TAG" -m "Release ${TAG} (${DATE}) — all gates green"

cat <<EOF

✅ ${TAG} ready.

   Push:      git push --follow-tags origin main
   Deploy:    docker compose -f docker-compose.yml build wms-web && docker compose up -d wms-web
   Verify:    curl -fsS http://<host>:8080/healthz
   Rollback:  git checkout <previous-tag> && docker compose build wms-web && docker compose up -d wms-web
EOF
