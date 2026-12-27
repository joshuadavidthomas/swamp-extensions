#!/usr/bin/env bash
# scripts/discover-extensions.sh all|changed
#
# Discover Swamp extensions (directories containing manifest.yaml) and their
# Deno tasks, emitting `extensions` and `deno_extensions` JSON arrays to
# $GITHUB_OUTPUT (when set) and stdout.
#
#   all      Every extension directory in the repository.
#   changed  Extensions to publish for the current GitHub Actions event:
#            - workflow_dispatch: MANUAL_EXTENSIONS (space-separated) or all
#            - push: manifests whose `version:` changed since BEFORE_SHA
set -euo pipefail

usage() {
  echo "usage: scripts/discover-extensions.sh all|changed" >&2
  exit 2
}

[[ $# -eq 1 ]] || usage
mode=$1

extract_version() {
  sed -nE 's/^version:[[:space:]]*["'\'']?([^"'\''[:space:]#]+)["'\'']?.*/\1/p' | head -n 1
}

find_all_manifests() {
  find . -mindepth 2 -name manifest.yaml \
    -not -path './.*' \
    -not -path '*/.*/*' \
    -not -path '*/node_modules/*' \
    | sed 's|^\./||' \
    | LC_ALL=C sort
}

candidates=()

case "$mode" in
  all)
    while IFS= read -r manifest; do
      [[ -n "$manifest" ]] || continue
      candidates+=("$(dirname "$manifest")")
    done < <(find_all_manifests)
    ;;

  changed)
    event_name="${EVENT_NAME:-push}"
    before_sha="${BEFORE_SHA:-}"
    manual_extensions="${MANUAL_EXTENSIONS:-}"

    if [ "$event_name" = "workflow_dispatch" ]; then
      if [ -n "$manual_extensions" ]; then
        read -r -a requested <<< "$manual_extensions"
        for dir in "${requested[@]}"; do
          dir="${dir%/}"
          if [[ "$dir" = /* || "$dir" = *..* || ! -f "$dir/manifest.yaml" ]]; then
            echo "::error::Invalid or missing extension manifest: $dir/manifest.yaml"
            exit 1
          fi
          candidates+=("$dir")
        done
      else
        while IFS= read -r manifest; do
          [[ -n "$manifest" ]] || continue
          candidates+=("$(dirname "$manifest")")
        done < <(find_all_manifests)
      fi
    else
      base="$before_sha"
      if [ -z "$base" ] || [[ "$base" =~ ^0+$ ]] || ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
        if git rev-parse --verify HEAD~1 >/dev/null 2>&1; then
          base=$(git rev-parse HEAD~1)
        else
          base=""
        fi
      fi

      changed_manifests=()
      if [ -n "$base" ]; then
        while IFS= read -r manifest; do
          [[ -n "$manifest" ]] || continue
          changed_manifests+=("$manifest")
        done < <(git diff --name-only --diff-filter=AM "$base" HEAD -- '*/manifest.yaml' | LC_ALL=C sort)
      else
        while IFS= read -r manifest; do
          [[ -n "$manifest" ]] || continue
          changed_manifests+=("$manifest")
        done < <(find_all_manifests)
      fi

      if [ "${#changed_manifests[@]}" -gt 0 ]; then
        for manifest in "${changed_manifests[@]}"; do
          new_ver=$(extract_version < "$manifest")
          old_ver=""
          if [ -n "$base" ] && git cat-file -e "${base}:${manifest}" 2>/dev/null; then
            old_ver=$(git show "${base}:${manifest}" | extract_version)
          fi

          if [ -z "$new_ver" ]; then
            echo "::warning::No version found in $manifest, skipping"
            continue
          fi

          if [ "$new_ver" != "$old_ver" ]; then
            dir=$(dirname "$manifest")
            echo "Version changed in $manifest: ${old_ver:-<new>} -> $new_ver"
            candidates+=("$dir")
          else
            echo "Skipping $manifest: version unchanged ($new_ver)"
          fi
        done
      fi
    fi
    ;;

  *)
    usage
    ;;
esac

extensions_json="[]"
deno_extensions_json="[]"
app_extensions_json="[]"

if [ "${#candidates[@]}" -gt 0 ]; then
  while IFS= read -r ext; do
    [[ -n "$ext" ]] || continue
    extensions_json=$(jq -c --arg ext "$ext" '. + [$ext]' <<< "$extensions_json")
    if [ -f "$ext/deno.json" ]; then
      entry=$(jq -c --arg path "$ext" '
        {
          path: $path,
          has_check: ((.tasks // {}) | has("check")),
          has_lint: ((.tasks // {}) | has("lint")),
          has_fmt_check: ((.tasks // {}) | has("fmt:check")),
          has_test: ((.tasks // {}) | has("test")),
          has_test_transport: ((.tasks // {}) | has("test:transport"))
        }
      ' "$ext/deno.json")
      deno_extensions_json=$(jq -c --argjson entry "$entry" '. + [$entry]' <<< "$deno_extensions_json")
    fi
    if [ -d "$ext/extensions/apps" ]; then
      while IFS= read -r app_yaml; do
        [[ -n "$app_yaml" ]] || continue
        app_dir=$(dirname "$app_yaml")
        if [ -f "$app_dir/package.json" ]; then
          app_extensions_json=$(jq -c --arg app "$app_dir" '. + [$app]' <<< "$app_extensions_json")
        fi
      done < <(find "$ext/extensions/apps" -mindepth 2 -maxdepth 2 -name app.yaml | LC_ALL=C sort)
    fi
  done < <(printf '%s\n' "${candidates[@]}" | LC_ALL=C sort -u)
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "extensions=$extensions_json" >> "$GITHUB_OUTPUT"
  echo "deno_extensions=$deno_extensions_json" >> "$GITHUB_OUTPUT"
  echo "app_extensions=$app_extensions_json" >> "$GITHUB_OUTPUT"
fi

echo "extensions=$extensions_json"
echo "deno_extensions=$deno_extensions_json"
echo "app_extensions=$app_extensions_json"
