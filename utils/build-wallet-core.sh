#!/usr/bin/env bash
# Stage the same browser package for pnpm, Vite, tests and Docker.
set -euo pipefail
cd "$(dirname "$0")/.."
pin=$(<.siros-wallet-core-rev)
[[ "$pin" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid .siros-wallet-core-rev" >&2; exit 1; }

core=${SIROS_WALLET_CORE_DIR:-}
if [[ -z "$core" && -e ../siros-wallet-core/.git ]]; then
	core=../siros-wallet-core
fi
if [[ -z "$core" ]]; then
	core=$(mktemp -d)
	trap 'rm -rf -- "$core"' EXIT
	git init -q "$core"
	git -C "$core" fetch --no-tags --depth=1 git@github.com:sirosfoundation/siros-wallet-core.git "$pin"
	git -C "$core" checkout -q --detach "$pin"
fi
if [[ "$(git -C "$core" rev-parse HEAD)" != "$pin" ]]; then
	echo "Expected siros-wallet-core at $pin. Set SIROS_WALLET_CORE_DIR to the matching checkout." >&2
	exit 1
fi

# Vite copies the entire public tree. Retire only generated proof packages
# from earlier pins so a new deployment carries exactly the selected build.
for previous in public/wallet-prover/*; do
	[[ ${previous##*/} =~ ^[0-9a-f]{40}$ && ${previous##*/} != "$pin" ]] || continue
	[[ -f "$previous/systems.js" && -f "$previous/siros_zkp_req_wasm_bg.wasm" ]] || continue
	rm -rf -- "$previous"
done

if [[ ${1:-} == --proofs ]]; then
	python3 "$core/proving/v2/stage.py"
	bash "$core/proving/v2/package.sh"
	out="public/wallet-prover/$pin"
	mkdir -p "$out"
	cp -R "$core/target/zkp-v2/bundled/." "$out/"
	for file in "$out"/*.js "$out"/*.wasm; do
		gzip -9nc "$file" > "$file.gz"
	done
	exit 0
fi

make -C "$core" npm-pkg VERSION="0.0.0-$pin"
mkdir -p vendor/siros-wallet-core
cp -R "$core/target/npm-pkg/." vendor/siros-wallet-core/

if [[ ${1:-} == --test ]]; then
	make -C "$core" sdk-fixture
	WALLET_CORE_VECTORS="$core/target/sdk-fixture" pnpm exec vitest run src/lib/wallet-core/issue.test.ts src/lib/wallet-core/inventory.test.ts src/lib/wallet-core/status.test.ts src/lib/wallet-core/payment.test.tsx
fi
