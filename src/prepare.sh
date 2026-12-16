#!/usr/bin/env bash
# src/prepare.sh — stage the directory the deploy scripts expect.
#
# run.sh, cli.sh and annotate.sh are copies of the scripts in Gregale's main
# repository (see UPSTREAM). There a release bundles the CLI
# at bin/gregale and its version at src/version.txt. Here the CLI is
# installed by gregale-dev/setup-gregale, so this script builds the same
# layout in the runner's temp directory and the scripts run unchanged.
#
# Inputs (env):
#   GREGALE_BIN          absolute path of the installed gregale executable
#   GREGALE_CLI_VERSION  version string reported by the setup step
# Output (GITHUB_OUTPUT):
#   path                 the staged directory, passed on as ACTION_PATH

set -euo pipefail

ACTION_PATH="${ACTION_PATH:-$(cd "$(dirname "$0")/.." && pwd)}"

bin="${GREGALE_BIN:-}"
if [ -z "$bin" ] || [ ! -x "$bin" ]; then
	echo "::error::gregale CLI not found: the setup step reported no executable (bin-path='${bin}')" >&2
	exit 1
fi
case "$bin" in
	/*) ;;
	*) bin="$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")" ;;
esac

base="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
stage="$(mktemp -d "${base%/}/gregale-deploy-stage.XXXXXX")"
mkdir -p "$stage/bin" "$stage/src"
cp "$ACTION_PATH/src/run.sh" "$ACTION_PATH/src/cli.sh" "$ACTION_PATH/src/annotate.sh" "$stage/src/"
ln -s "$bin" "$stage/bin/gregale"

# "gregale v0.1.18-rc.406" -> "v0.1.18-rc.406"; anything unexpected is kept as is.
reported="${GREGALE_CLI_VERSION:-}"
if [ -z "$reported" ]; then
	reported="$("$bin" --version 2>/dev/null | tr -d '\r' | head -n 1 || true)"
fi
version="$(printf '%s\n' "$reported" | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?' | head -n 1 || true)"
if [ -z "$version" ]; then
	version="${reported:-unknown}"
fi
printf '%s\n' "$version" >"$stage/src/version.txt"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
	echo "path=$stage" >>"$GITHUB_OUTPUT"
fi
echo "Staged the deploy scripts at $stage with gregale $version"
