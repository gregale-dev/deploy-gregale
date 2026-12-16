#!/usr/bin/env bash
# scripts/sync-upstream.sh TAG — refresh the scripts this Action shares with
# Gregale's main repository from one of its release tags, and pin the CLI
# this Action installs to the same release.
#
#   scripts/sync-upstream.sh v0.1.18-rc.406
#
# Changes src/run.sh, src/cli.sh, src/annotate.sh, UPSTREAM and the
# cli-version default in action.yml. Review the diff, run the tests, commit.

set -euo pipefail

tag="${1:?usage: scripts/sync-upstream.sh vX.Y.Z[-rc.N]}"
if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
	echo "not a release tag: $tag" >&2
	exit 2
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
repo="poyrazK/faas"
path=".github/actions/deploy"
base="https://raw.githubusercontent.com/${repo}/${tag}/${path}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

for f in run.sh cli.sh annotate.sh; do
	curl -fsSL "$base/src/$f" -o "$tmp/$f"
	bash -n "$tmp/$f"
done

# An annotated tag lists its commit on the peeled "^{}" line.
commit="$(git ls-remote "https://github.com/${repo}.git" "refs/tags/${tag}" "refs/tags/${tag}^{}" |
	awk -v t="refs/tags/${tag}" '{ sha[$2] = $1 } END { p = t "^{}"; print ((p in sha) ? sha[p] : sha[t]) }')"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
	echo "could not resolve ${tag} in ${repo}" >&2
	exit 1
fi

for f in run.sh cli.sh annotate.sh; do
	cp "$tmp/$f" "$root/src/$f"
	chmod 0755 "$root/src/$f"
done

cat >"$root/UPSTREAM" <<UPSTREAM_EOF
repository=${repo}
path=${path}
tag=${tag}
commit=${commit}
UPSTREAM_EOF
# A sync drops any local patch UPSTREAM listed. The tests fail if upstream
# still lacks it; reapply it and add the patches= line back in that case.

# The one line in action.yml that carries the "cli-version-pin" marker.
TAG="$tag" perl -pi -e 's/default: "[^"]*" # cli-version-pin/default: "$ENV{TAG}" # cli-version-pin/' "$root/action.yml"
if ! grep -q "default: \"${tag}\" # cli-version-pin" "$root/action.yml"; then
	echo "action.yml: cli-version pin line not found" >&2
	exit 1
fi

echo "Synced ${path} from ${repo}@${tag} (${commit})"
