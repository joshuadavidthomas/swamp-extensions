#!/usr/bin/env bash
# scripts/swamp.sh COMMAND [ARGS]: Swamp CLI helpers for GitHub Actions.
#
#   check-auth optional|required [EXT]  Verify SWAMP_API_KEY (or SWAMP_SIGNIN_TOKEN
#                                       for optional mode); writes `available` to
#                                       $GITHUB_OUTPUT when optional.
#   install                             Install Swamp CLI into $HOME/.local/bin,
#                                       add it to $GITHUB_PATH, and print version.
#   prepare EXT                         Run EXT's `publish:prepare` Deno task, if it has
#                                       one. It rewrites source files, so run it only
#                                       in a checkout you will throw away.
#   fmt EXT                             Run `swamp extension fmt EXT/manifest.yaml --check --json`.
#   quality EXT                         Run `swamp extension quality` and append summary.
#   dry-run EXT                         Run `swamp extension push --dry-run --json`,
#                                       allowing only `version-exists` as a notice.
#   check-version EXT                   Compare local manifest version against registry;
#                                       writes name, local_version, published_version,
#                                       and should_publish to $GITHUB_OUTPUT.
#   publish EXT                         Publish EXT with `--yes --json` (or `--dry-run --json`
#                                       when DRY_RUN=true) and append summary.
set -euo pipefail

usage() {
  echo "usage: scripts/swamp.sh check-auth|install|prepare|fmt|quality|dry-run|check-version|publish [ARGS]" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
cmd=$1
shift

append_summary() {
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    cat >> "$GITHUB_STEP_SUMMARY"
  else
    cat >/dev/null
  fi
}

write_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "$1" >> "$GITHUB_OUTPUT"
  fi
}

extract_version() {
  sed -nE 's/^version:[[:space:]]*["'\'']?([^"'\''[:space:]#]+)["'\'']?.*/\1/p' | head -n 1
}

extract_dependencies() {
  python3 - "$1" <<'PY'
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


in_deps = False
in_flow = False
flow_buf: list[str] = []
with open(sys.argv[1], encoding="utf-8") as fh:
    for raw_line in fh:
        line = raw_line.rstrip("\r\n")
        if in_flow:
            cleaned = strip_comment(line)
            if "]" in cleaned:
                before, _ = cleaned.split("]", 1)
                flow_buf.append(before)
                for val in parse_flow_items("\n".join(flow_buf)):
                    print(val)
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
                    print(val)
                continue
            in_deps = False
            if line.startswith("dependencies:"):
                rest = strip_comment(line[len("dependencies:"):]).strip()
                if rest.startswith("["):
                    after = rest[1:]
                    if "]" in after:
                        inner, _ = after.split("]", 1)
                        for val in parse_flow_items(inner):
                            print(val)
                    else:
                        in_flow = True
                        flow_buf = [after]
                elif not rest:
                    in_deps = True
            continue
        if in_deps and stripped.startswith("-"):
            val = parse_scalar(stripped[1:])
            if val:
                print(val)

if in_flow:
    print(f"Unclosed flow sequence in {sys.argv[1]}", file=sys.stderr)
    sys.exit(1)
PY
}

verify_dependencies() {
  local manifest=$1
  local ext_name=$2
  local deps dep dep_name dep_json

  if ! deps=$(extract_dependencies "$manifest"); then
    echo "::error::Failed to parse dependencies from $manifest; cannot verify prerequisites for $ext_name."
    exit 1
  fi

  while IFS= read -r dep; do
    [[ -n "$dep" ]] || continue
    if [[ "$dep" == @* ]]; then
      dep_name="${dep#@}"
      dep_name="@${dep_name%%@*}"
    else
      dep_name="${dep%%@*}"
    fi
    if ! dep_json=$(swamp extension version "$dep_name" --json) || \
      ! jq -e '(.currentPublished // "") != ""' <<< "$dep_json" >/dev/null 2>&1; then
      echo "::error::Prerequisite dependency $dep is not published in the Swamp registry yet; cannot publish $ext_name."
      exit 1
    fi
  done <<< "$deps"
}

case "$cmd" in
  check-auth)
    [[ $# -ge 1 ]] || usage
    mode=$1
    ext="${2:-}"

    case "$mode" in
      optional)
        if [ -n "${SWAMP_API_KEY:-}" ] || [ -n "${SWAMP_SIGNIN_TOKEN:-}" ]; then
          write_output "available=true"
        else
          write_output "available=false"
          echo "::notice title=Swamp checks skipped::SWAMP_API_KEY secret is not available in this run. Configure SWAMP_API_KEY (and optionally SWAMP_SIGNIN_TOKEN) in repository secrets to enable Swamp extension checks."
          append_summary <<EOF
### Swamp checks skipped${ext:+ for \`$ext\`}

Swamp CLI requires a Swamp Club credential (\`SWAMP_API_KEY\`, plus optional \`SWAMP_SIGNIN_TOKEN\`).
Configure \`SWAMP_API_KEY\` in repository secrets to enable \`swamp extension fmt\`, \`quality\`, and \`push --dry-run\` on pushes and same-repo pull requests. (Repository secrets are not exposed to fork PRs.)
EOF
        fi
        ;;
      required)
        if [ -z "${SWAMP_API_KEY:-}" ]; then
          echo "::error::SWAMP_API_KEY secret is not configured in the 'publish' environment."
          exit 1
        fi
        ;;
      *)
        usage
        ;;
    esac
    ;;

  install)
    install_dir="$HOME/.local/bin"
    mkdir -p "$install_dir"
    curl -fsSL https://swamp.club/install.sh | sh -s -- -d "$install_dir"
    if [ -n "${GITHUB_PATH:-}" ]; then
      echo "$install_dir" >> "$GITHUB_PATH"
    fi
    "$install_dir/swamp" --version
    ;;

  prepare)
    [[ $# -eq 1 ]] || usage
    ext=$1
    if [ -f "$ext/deno.json" ] && jq -e '.tasks["publish:prepare"]' "$ext/deno.json" >/dev/null; then
      (cd "$ext" && deno task publish:prepare)
    fi
    ;;

  fmt)
    [[ $# -eq 1 ]] || usage
    ext=$1
    swamp extension fmt "$ext/manifest.yaml" --check --json
    ;;

  quality)
    [[ $# -eq 1 ]] || usage
    ext=$1
    out=$(mktemp)
    trap 'rm -f "$out"' EXIT

    swamp extension quality "$ext/manifest.yaml" --json | tee "$out"
    {
      echo "### Swamp quality: \`$ext\`"
      echo ""
      jq -r '
        "- **Score:** \(.earnedPoints)/\(.maxEarnablePoints) (\(.percentage)%), Grade **\(.grade)**"
        + (if .ifProvisionalEarned != null then " (+\(.provisionalPoints) provisional → \(.ifProvisionalEarned.percentage)%, Grade **\(.ifProvisionalEarned.grade)**)" else "" end),
        "- **Registry scorable:** \(.registryScorable)",
        "- **Archive size:** \(.archiveSize) bytes",
        "- **Content hash:** `\(.cacheHash)`"
      ' "$out"
    } | append_summary
    ;;

  dry-run)
    [[ $# -eq 1 ]] || usage
    ext=$1
    out=$(mktemp)
    err=$(mktemp)
    trap 'rm -f "$out" "$err"' EXIT

    set +e
    swamp extension push "$ext/manifest.yaml" --dry-run --json >"$out" 2>"$err"
    status=$?
    set -e

    cat "$out"

    if [ "$status" -ne 0 ]; then
      if jq -e '
        .status == "dry_run"
        and ((.registryChecks // []) | length > 0)
        and (((.registryChecks // []) | map(select(.status == "failed" or (.status == "not-run" and .cause == "registry-unavailable")))) | length > 0)
        and (((.registryChecks // []) | map(select(.status == "failed" or (.status == "not-run" and .cause == "registry-unavailable"))) | all(.name == "version-exists" and .status == "failed")))
      ' "$out" >/dev/null 2>&1; then
        version_msg=$(jq -r '.registryChecks[] | select(.name == "version-exists") | .message' "$out")
        err_msg=$(jq -r '.error // empty' "$err" 2>/dev/null || true)
        if [ -z "$err_msg" ] || [ "$err_msg" = "$version_msg" ]; then
          echo "::notice title=Version already published::$version_msg"
        else
          cat "$err" >&2
          exit "$status"
        fi
      else
        cat "$err" >&2
        exit "$status"
      fi
    fi

    jq -r '
      (.unresolvedWarnings // [])
      | map(select(.ruleId != "adversarial-review-report"))
      | .[]
      | "::warning title=\(.ruleId)::\(.message)"
    ' "$out"

    {
      echo ""
      echo "#### Dry-run registry checks"
      echo ""
      jq -r '
        (.registryChecks // [])
        | .[]
        | "- **\(.name):** `\(.status)` — \(.message)"
      ' "$out"
    } | append_summary
    ;;

  check-version)
    [[ $# -eq 1 ]] || usage
    ext=$1
    manifest="$ext/manifest.yaml"

    local_version=$(extract_version < "$manifest")
    if [ -z "$local_version" ]; then
      echo "::error::Could not determine version from $manifest"
      exit 1
    fi

    version_json=$(swamp extension version --manifest "$manifest" --json)
    echo "$version_json"

    ext_name=$(jq -r '.extensionName' <<< "$version_json")
    published=$(jq -r '.currentPublished // ""' <<< "$version_json")

    write_output "name=$ext_name"
    write_output "local_version=$local_version"
    write_output "published_version=$published"

    if [ "$local_version" = "$published" ]; then
      write_output "should_publish=false"
      echo "::notice title=Already published::$ext_name@$local_version is already published; skipping."
      append_summary <<EOF
### Skipped \`$ext_name@$local_version\`

Version \`$local_version\` is already published in the Swamp registry.
EOF
    else
      write_output "should_publish=true"
    fi
    ;;

  publish)
    [[ $# -eq 1 ]] || usage
    ext=$1
    manifest="$ext/manifest.yaml"
    ext_name="${EXT_NAME:-$ext}"
    local_version="${LOCAL_VERSION:-$(extract_version < "$manifest")}"
    dry_run="${DRY_RUN:-false}"

    out=$(mktemp)
    trap 'rm -f "$out"' EXIT

    if [ "$dry_run" = "true" ]; then
      swamp extension push "$manifest" --dry-run --json | tee "$out"
      {
        echo ""
        echo "### Dry-run publish: \`$ext_name@$local_version\`"
        echo ""
        jq -r '
          (.registryChecks // [])
          | .[]
          | "- **\(.name):** `\(.status)` — \(.message)"
        ' "$out"
      } | append_summary
    else
      verify_dependencies "$manifest" "$ext_name"
      swamp extension push "$manifest" --yes --json | tee "$out"
      {
        echo ""
        echo "### Published \`$ext_name@$local_version\`"
        echo ""
        jq -r --arg local_version "$local_version" '
          "- **Version:** `\(.version // $local_version)`",
          (if .visibility != null then "- **Visibility:** `\(.visibility)`" else empty end),
          (if .contentHash != null then "- **Content hash:** `\(.contentHash)`" else empty end)
        ' "$out"
      } | append_summary
    fi
    ;;

  *)
    usage
    ;;
esac
