#!/usr/bin/env bash
# Sets the values that follow flake.lock and bun.lock, which Renovate cannot
# update: the Playwright and Bun versions in package.json, and the hash of the
# installed dependencies in docker.nix. Changes nothing when they are current.
set -euo pipefail
cd "$(dirname "$0")/.."

playwright=$(nix eval --raw --inputs-from . nixpkgs#playwright-driver.version)
bun=$(nix shell .#runtime --command bun --version)

sed -i -E \
  -e "s|^(  \"packageManager\": \"bun@)[^\"]*|\\1$bun|" \
  -e "s|^(    \"@playwright/test\": \")[^\"]*|\\1$playwright|" \
  package.json
if ! grep -qF "\"packageManager\": \"bun@$bun\"" package.json ||
  ! grep -qF "\"@playwright/test\": \"$playwright\"" package.json; then
  echo "package.json has no packageManager or @playwright/test line to set." >&2
  exit 1
fi
# Runs every time, so that a run after a failed one still brings bun.lock in line.
nix shell .#runtime --command bun install --lockfile-only --ignore-scripts

log=$(mktemp)
trap 'rm -f "$log"' EXIT
if ! nix build --no-link .#dependencies 2>&1 | tee "$log"; then
  got=$(sed -n -E 's/^ *got: +(sha256-[A-Za-z0-9+/]{43}=)$/\1/p' "$log")
  if [[ $(wc -w <<<"$got") != 1 ]]; then
    echo "The dependencies failed to build for a reason other than their hash." >&2
    exit 1
  fi
  sed -i -E "s|^(        outputHash = \")[^\"]*|\\1$got|" docker.nix
  nix build --no-link .#dependencies
fi
