#!/usr/bin/env bash
# Prints the `builds` row of src/client-identity.ts for the agy release the
# update manifest currently serves: its version and the build changelist (`cl`)
# embedded in the binary, read with `strings`. Also prints the Go toolchain the
# binary was built with (`go version`, or the embedded toolchain string when the
# binary carries no Go build info): when it differs from the toolchain
# scripts/build-helper.sh pins, the helper's TLS ClientHello needs a new capture.
#
# Usage: scripts/agy-build-row.sh [manifest key, default linux_amd64]
set -euo pipefail

key=${1:-linux_amd64}
manifest=$(curl -fsS "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/$key.json")
version=$(jq -r .version <<<"$manifest")
url=$(jq -r .url <<<"$manifest")
sha512=$(jq -r .sha512 <<<"$manifest")

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL -o "$tmp/agy.tar.gz" "$url"
echo "$sha512  $tmp/agy.tar.gz" | sha512sum -c --quiet
tar -xzf "$tmp/agy.tar.gz" -C "$tmp"
bin=$tmp/antigravity
[ -f "$bin" ] || { echo "no antigravity binary in $url" >&2; exit 1; }

# The build embeds its source snapshot as googlefile:/google_src/files/<cl>/depot/google3.
cl=$(strings -n 8 "$bin" | sed -n 's|^googlefile:/google_src/files/\([0-9][0-9]*\)/depot/google3$|\1|p' | sort -u)
if [ -z "$cl" ] || [ "$(wc -l <<<"$cl")" -ne 1 ]; then
	echo "expected one changelist in $bin, found: ${cl:-none}" >&2
	exit 1
fi

go_version=$(go version "$bin" 2>/dev/null || true)
go_version=${go_version#*: }
if [ -z "$go_version" ]; then
	go_version=$(strings -n 8 "$bin" | grep -oE 'go1\.[0-9]+[^ ]* cl/[0-9]+ \+[0-9a-f]+' | sort -u | head -n 1 || true)
fi

echo "{ version: \"$version\", cl: \"$cl\" },"
echo "built with: ${go_version:-unknown}"
echo "helper pin: $(sed -n 's/^GO_COMMIT=//p' "$(dirname "$0")/build-helper.sh")"
