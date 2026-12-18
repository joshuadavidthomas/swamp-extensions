#!/usr/bin/env bash
# scripts/spec-drift.sh: weekly check of what an extension depends on.
#
#   check PACKAGE REPORT [RECORD]
#                  Compare what the provider publishes with PACKAGE/spec/, or
#                  compare RECORD when an earlier job recorded it. On drift,
#                  write the Markdown report to REPORT and `drift=true` to
#                  $GITHUB_OUTPUT. Fails when the comparison could not be made.
#   issue PACKAGE REPORT
#                  Open an issue with REPORT as its body, or update the one
#                  already open. Needs GH_TOKEN and GITHUB_REPOSITORY.
#
# PACKAGE is sprites, t3code or cloudflare-swamp-worker. REPORT and RECORD hold
# text from outside this repository: pass them only as files.
set -euo pipefail

usage() {
  echo "usage: scripts/spec-drift.sh check PACKAGE REPORT [RECORD] | issue PACKAGE REPORT" >&2
  exit 2
}

[[ $# -eq 3 || ($# -eq 4 && $1 == check) ]] || usage
cmd=$1
package=$2
report=$3
record=${4:-}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# The open issue is found by its title, so changing one starts a new issue.
case "$package" in
  sprites)
    title="Sprites API spec changed"
    failed="Sprites spec check failed"
    subject="The published specs"
    task=(spec:report)
    ;;
  t3code)
    title="T3 Code release changed what t3code uses"
    failed="T3 Code release check failed"
    subject="The latest release"
    task=(spec:report)
    ;;
  cloudflare-swamp-worker)
    title="Cloudflare Swamp Worker dependencies changed"
    failed="Cloudflare Swamp Worker dependency check failed"
    subject="The pinned npm packages"
    task=(drift:report)
    ;;
  *) usage ;;
esac

# Exit status of a package's report task on drift.
drift_status=10

case "$cmd" in
  check)
    if [ -n "$record" ]; then
      # The task runs in the package's folder.
      task=(spec:compare "$(cd "$(dirname "$record")" && pwd)/$(basename "$record")")
    fi
    status=0
    deno task --cwd "$root/$package" "${task[@]}" > "$report" || status=$?

    case "$status" in
      0) drift=false ;;
      "$drift_status") drift=true ;;
      *)
        echo "::error title=$failed::$subject could not be compared. This says nothing about drift; see the log."
        exit 1
        ;;
    esac
    if [ ! -s "$report" ]; then
      echo "::error title=$failed::The spec check printed no result."
      exit 1
    fi

    echo "drift=$drift"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      echo "drift=$drift" >> "$GITHUB_OUTPUT"
    fi
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      cat "$report" >> "$GITHUB_STEP_SUMMARY"
    fi
    ;;

  issue)
    [ -s "$report" ] || { echo "::error::No report at $report"; exit 1; }
    export ISSUE_TITLE="$title"

    # Only this workflow's own issue counts; anyone can open one with its title.
    numbers=$(gh api --method GET --paginate "repos/$GITHUB_REPOSITORY/issues" \
      -f state=open -f creator="github-actions[bot]" -f per_page=100 \
      --jq '.[] | select(.pull_request == null and .title == env.ISSUE_TITLE) | .number')
    number=$(sort -n <<< "$numbers" | head -n 1)

    if [ -z "$number" ]; then
      gh issue create --repo "$GITHUB_REPOSITORY" --title "$ISSUE_TITLE" --body-file "$report"
      exit 0
    fi

    current=$(gh api "repos/$GITHUB_REPOSITORY/issues/$number" --jq '.body // ""' | tr -d '\r')
    if [ "$current" = "$(cat "$report")" ]; then
      echo "Issue #$number is already up to date."
      exit 0
    fi
    gh issue edit "$number" --repo "$GITHUB_REPOSITORY" --body-file "$report"
    # Editing a body notifies nobody; a comment does.
    gh issue comment "$number" --repo "$GITHUB_REPOSITORY" \
      --body "The differences changed. The report above is up to date."
    ;;

  *)
    usage
    ;;
esac
