#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }

pin=$(<.siros-wallet-core-rev)
[[ $pin =~ ^[0-9a-f]{40}$ ]] || fail "Invalid .siros-wallet-core-rev"
core=${SIROS_WALLET_CORE_DIR:-../siros-wallet-core}
revision=$pin
profile=release
if [[ ${1:-} == --dev ]]; then
	[[ -z ${CI:-} ]] || fail "CI requires the pinned wallet-core"
	[[ -f ${2:-}/crates/engine-adapter-wasm/Cargo.toml ]] || fail "Use pnpm wallet-core:dev ../siros-wallet-core"
	core=$2
	profile=dev
	revision=local
	shift 2
fi

proofs=false
test=false
watch=false
for option in "$@"; do
	case "$option" in
		--proofs) proofs=true ;;
		--test) test=true ;;
		--watch) watch=true ;;
		*) fail "Unknown option: $option" ;;
	esac
done

if $watch; then
	[[ $profile == dev ]] || fail "Use pnpm wallet-core:dev ../siros-wallet-core --watch"
	sources=("$core"/{crates,.cargo,Cargo.toml,Cargo.lock,Makefile,rust-toolchain.toml})
	args=(--dev "$core")
	if $proofs; then sources+=("$core/proving"); args+=(--proofs); fi
	if $test; then args+=(--test); fi
	stamp=$(mktemp)
	trap 'rm -f -- "$stamp"' EXIT
	while true; do
		touch "$stamp"
		bash utils/build-wallet-core.sh "${args[@]}" || echo "Build failed. Edit a source to retry." >&2
		echo "Watching $core for changes..."
		until [[ -n $(find "${sources[@]}" -name target -prune -o -newer "$stamp" -print -quit) ]]; do sleep 1; done
	done
fi

is_pinned() {
	[[ -e $core/.git && $(git -C "$core" rev-parse HEAD) == "$pin" &&
		-z $(git -C "$core" status --porcelain) ]]
}

# Leave a developer's working tree alone.
if [[ $profile == release ]] && ! is_pinned; then
	[[ -z ${SIROS_WALLET_CORE_DIR:-} ]] || fail "Expected a clean checkout at $pin"
	source=git@github.com:sirosfoundation/siros-wallet-core.git
	if git -C "$core" cat-file -e "$pin^{commit}" 2>/dev/null; then source=$(cd "$core" && pwd); fi
	core=$(mktemp -d)
	trap 'rm -rf -- "$core"' EXIT
	git init -q "$core"
	git -C "$core" fetch --no-tags --depth=1 "$source" "$pin"
	git -C "$core" checkout -q --detach "$pin"
fi

# Finish compiling before replacing the running wallet's assets.
if [[ $profile == dev ]] || ! $proofs || $test; then
	make -C "$core" npm-pkg NPM_PROFILE="$profile" VERSION="0.0.0-$revision"
	if $test; then make -C "$core" sdk-fixture; fi
fi
if $proofs; then make -C "$core" npm-prover; fi
# Vite publishes everything in public, including obsolete prover builds.
for previous in public/wallet-prover/*; do
	name=${previous##*/}
	[[ $name == local || $name =~ ^[0-9a-f]{40}$ ]] || continue
	[[ $name != "$pin" && -f $previous/systems.js && -f $previous/siros_zkp_req_wasm_bg.wasm ]] && rm -rf -- "$previous"
done
if $proofs; then
	out="public/wallet-prover/$revision"
	mkdir -p "$out"
	cp -R "$core/target/zkp-v2/bundled/." "$out/"
	if [[ $profile == release ]]; then
		gzip -9knf "$out"/*.js "$out"/*.wasm
		if ! $test; then exit 0; fi
	fi
fi

mkdir -p vendor
staged=$(mktemp -d vendor/.wallet-core.XXXXXX)
cp -R "$core/target/npm-pkg/." "$staged/"
rm -rf -- vendor/siros-wallet-core vendor/wallet-core-fixtures
mv "$staged" vendor/siros-wallet-core
if $test; then
	cp -R "$core/target/sdk-fixture" vendor/wallet-core-fixtures
	WALLET_CORE_VECTORS=vendor/wallet-core-fixtures pnpm exec vitest run tests/integration/wallet-core
fi
