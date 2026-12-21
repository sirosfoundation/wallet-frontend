#!/usr/bin/env bash
# Only for deployments enabling the experimental Longfellow v2 presenter.
set -euo pipefail

revision=f06ed67e27b21243a8bdfde6eaad77a43aa377bb
out="$(cd "$(dirname "$0")/.." && pwd)/public/wallet-prover"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# Read the same Git objects even when a local checkout has unstaged changes.
repo=${SIROS_WALLET_CORE_DIR:-}
if [[ -z "$repo" ]]; then
	repo="$work/repo"
	git init --quiet "$repo"
	git -C "$repo" fetch --no-tags --depth=1 https://github.com/sirosfoundation/siros-wallet-core.git "$revision"
fi
core="$work/core"
mkdir "$core"
git -C "$repo" archive "$revision" | tar -xf - -C "$core"

if [[ -n "${LONGFELLOW_DIR:-}" ]]; then
	python3 "$core/proving/v2/stage.py" --source "$LONGFELLOW_DIR"
else
	# The upstream script uses SSH for this public repository.
	GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.https://github.com/google/.insteadOf \
		GIT_CONFIG_VALUE_0=git@github.com:google/ python3 "$core/proving/v2/stage.py"
fi

# package.sh checks the four tracked archives and generates notices offline.
(cd "$core/proving" && cargo fetch --locked --target wasm32-unknown-unknown)
bash "$core/proving/v2/package.sh"
pkg="$core/target/zkp-v2/bundled"
mkdir -p "$out/circuits"
cp "$pkg"/{siros_zkp_req_wasm.js,siros_zkp_req_wasm_bg.wasm,systems.js,LICENSE,THIRD_PARTY_NOTICES.txt} "$out/"
cp "$pkg"/circuits/*.lfa2.zst "$out/circuits/"
# Keep the raw files for servers and clients without gzip support.
for file in "$out"/siros_zkp_req_wasm{.js,_bg.wasm}; do
	gzip -9nc "$file" > "$file.gz"
done
echo "Staged siros-wallet-core $revision in $out"
