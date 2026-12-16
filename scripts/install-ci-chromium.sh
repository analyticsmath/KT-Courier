#!/usr/bin/env bash
# The browser dependencies are provided by Ubuntu. Optional Microsoft apt
# feeds on hosted runners can return 403 even when every Ubuntu mirror works.
# Disable only Microsoft-only source files for this installation, then
# restore them. Keep apt signature verification and fail on real install errors.
set -euo pipefail
if [[ "${GITHUB_ACTIONS:-}" != true ]]; then
  echo "This installer is intended for GitHub Actions hosted Linux runners." >&2
  exit 1
fi
shopt -s nullglob
disabled_sources=()
restore_sources() {
  for source in "${disabled_sources[@]}"; do
    sudo mv -- "$source.kt-playwright-disabled" "$source"
  done
}
trap restore_sources EXIT
for source in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
  urls=$(grep -Eo 'https?://[^[:space:]]+' "$source" || true)
  if [[ -n "$urls" ]] && ! grep -Evq '^https://packages\.microsoft\.com(/|$)' <<< "$urls"; then
    sudo mv -- "$source" "$source.kt-playwright-disabled"
    disabled_sources+=("$source")
  fi
done
node node_modules/playwright/cli.js install --with-deps chromium
