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

# Topologically sort extension directories using manifest.yaml `name:` and
# `dependencies:` so prerequisites always precede dependents, breaking ties
# alphabetically (ASCII/C order).
sort_extensions() {
  python3 - "$@" <<'PY'
import heapq
import os
import sys


def strip_comment(raw: str) -> str:
    quote = ""
    for i, ch in enumerate(raw):
        if quote:
            if ch == quote:
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "#" and (i == 0 or raw[i - 1].isspace()):
            return raw[:i]
    return raw


def parse_scalar(raw: str) -> str:
    s = strip_comment(raw).strip()
    if not s:
        return ""
    if s[0] in ("'", '"'):
        quote = s[0]
        end = s.find(quote, 1)
        return s[1:end] if end != -1 else s[1:]
    return s


def parse_flow_items(buf: str) -> list[str]:
    items: list[str] = []
    cur: list[str] = []
    quote = ""
    for ch in buf:
        if quote:
            cur.append(ch)
            if ch == quote:
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
            cur.append(ch)
        elif ch == ",":
            val = parse_scalar("".join(cur))
            if val:
                items.append(val)
            cur = []
        else:
            cur.append(ch)
    val = parse_scalar("".join(cur))
    if val:
        items.append(val)
    return items


def normalize_dep_name(dep: str) -> str:
    if dep.startswith("@"):
        return "@" + dep[1:].split("@", 1)[0]
    return dep.split("@", 1)[0]


def parse_manifest(path: str) -> tuple[str, list[str]]:
    name = ""
    deps: list[str] = []
    in_deps = False
    in_flow = False
    flow_buf: list[str] = []
    with open(path, encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.rstrip("\r\n")
            if in_flow:
                cleaned = strip_comment(line)
                if "]" in cleaned:
                    before, _ = cleaned.split("]", 1)
                    flow_buf.append(before)
                    deps.extend(parse_flow_items("\n".join(flow_buf)))
                    flow_buf = []
                    in_flow = False
                else:
                    flow_buf.append(cleaned)
                continue
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if not line[0].isspace():
                if in_deps and line.startswith("-"):
                    val = parse_scalar(line[1:])
                    if val:
                        deps.append(val)
                    continue
                in_deps = False
                if line.startswith("name:"):
                    name = parse_scalar(line[len("name:"):])
                elif line.startswith("dependencies:"):
                    rest = strip_comment(line[len("dependencies:"):]).strip()
                    if rest.startswith("["):
                        after = rest[1:]
                        if "]" in after:
                            inner, _ = after.split("]", 1)
                            deps.extend(parse_flow_items(inner))
                        else:
                            in_flow = True
                            flow_buf = [after]
                    elif not rest:
                        in_deps = True
                continue
            if in_deps and stripped.startswith("-"):
                val = parse_scalar(stripped[1:])
                if val:
                    deps.append(val)
    if in_flow:
        print(f"Unclosed flow sequence in {path}", file=sys.stderr)
        sys.exit(1)
    return name, deps


dirs = sorted(set(d for d in sys.argv[1:] if d))
name_to_dir: dict[str, str] = {}
raw_deps: dict[str, list[str]] = {}

for d in dirs:
    manifest = os.path.join(d, "manifest.yaml")
    if not os.path.isfile(manifest):
        raw_deps[d] = []
        continue
    name, deps = parse_manifest(manifest)
    if name:
        name_to_dir[name] = d
    raw_deps[d] = deps

adj: dict[str, set[str]] = {d: set() for d in dirs}
in_degree: dict[str, int] = {d: 0 for d in dirs}

for d in dirs:
    seen_prereqs: set[str] = set()
    for dep in raw_deps[d]:
        prereq = name_to_dir.get(normalize_dep_name(dep))
        if prereq and prereq != d and prereq not in seen_prereqs:
            seen_prereqs.add(prereq)
            adj[prereq].add(d)
            in_degree[d] += 1

heap = [d for d in dirs if in_degree[d] == 0]
heapq.heapify(heap)
ordered: list[str] = []

while heap:
    u = heapq.heappop(heap)
    ordered.append(u)
    for v in sorted(adj[u]):
        in_degree[v] -= 1
        if in_degree[v] == 0:
            heapq.heappush(heap, v)

if len(ordered) < len(dirs):
    remaining = sorted(set(dirs) - set(ordered))
    print(
        f"::warning::Dependency cycle detected among extensions: {', '.join(remaining)}",
        file=sys.stderr,
    )
    ordered.extend(remaining)

for d in ordered:
    print(d)
PY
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
        done < <(git diff --no-renames --name-only --diff-filter=AM "$base" HEAD -- '*/manifest.yaml' | LC_ALL=C sort)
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
  if ! sorted_exts=$(sort_extensions "${candidates[@]}"); then
    echo "::error::Failed to topologically sort extension manifests."
    exit 1
  fi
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
  done <<< "$sorted_exts"
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "extensions=$extensions_json" >> "$GITHUB_OUTPUT"
  echo "deno_extensions=$deno_extensions_json" >> "$GITHUB_OUTPUT"
  echo "app_extensions=$app_extensions_json" >> "$GITHUB_OUTPUT"
fi

echo "extensions=$extensions_json"
echo "deno_extensions=$deno_extensions_json"
echo "app_extensions=$app_extensions_json"
