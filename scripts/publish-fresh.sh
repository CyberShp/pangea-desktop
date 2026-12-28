#!/usr/bin/env bash
set -euo pipefail
dir=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/.."
test "$GITHUB_REPOSITORY" = "CyberShp/pangea-desktop"
test "$GITHUB_REF" = refs/heads/langgraph
test "$GITHUB_EVENT_NAME" = workflow_dispatch
test "$PANGEA_RELEASE_CHANNEL" = release
# Verify both signatures and bind the executable prefix to Windows acceptance.
EXPECTED="${EXPECTED:?missing Windows acceptance digest}" node scripts/release-fresh.mjs verify "$REQUESTED_VERSION" "$PANGEA_DESKTOP_SHA" "$dir"
test "$(git rev-parse HEAD)" = "$PANGEA_DESKTOP_SHA"
test "$(gh api "repos/$GITHUB_REPOSITORY/branches/langgraph" --jq .commit.sha)" = "$PANGEA_DESKTOP_SHA"
node scripts/assert-release-version-available.mjs
tag="v$REQUESTED_VERSION"
files=("$dir"/*)
test "${#files[@]}" = 5
(cd "$dir" && sha256sum --check "PANGEA-Desktop-Setup-$REQUESTED_VERSION-x64.exe.sha256")
# Create a new draft by ID. Never update or reuse a pre-existing release.
id=$(gh api -X POST "repos/$GITHUB_REPOSITORY/releases" -f tag_name="$tag" -f name="PANGEA Desktop $REQUESTED_VERSION" \
  -f target_commitish="$PANGEA_DESKTOP_SHA" -F draft=true -F prerelease=false -F generate_release_notes=true --jq .id)
[[ "$id" =~ ^[0-9]+$ ]]
echo "Created draft ID $id for $tag"
for file in "${files[@]}"; do
  name=$(basename "$file")
  digest=$(sha256sum "$file" | cut -d' ' -f1)
  actual=$(gh api -X POST "https://uploads.github.com/repos/$GITHUB_REPOSITORY/releases/$id/assets?name=$name" \
    -H 'Content-Type: application/octet-stream' --input "$file" --jq .digest)
  test "$actual" = "sha256:$digest"
done
release="repos/$GITHUB_REPOSITORY/releases/$id"
verify_assets() {
  gh api "$release" | python3 scripts/check-release-assets.py "$dir" "$1" "$tag" "$PANGEA_DESKTOP_SHA"
}
verify_assets draft
test "$(gh api "repos/$GITHUB_REPOSITORY/branches/langgraph" --jq .commit.sha)" = "$PANGEA_DESKTOP_SHA"
gh api -X PATCH "$release" -F draft=false --jq .html_url
verify_assets published
test "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" --jq .object.sha)" = "$PANGEA_DESKTOP_SHA"
