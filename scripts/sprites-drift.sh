#!/usr/bin/env bash
# scripts/sprites-drift.sh check|issue REPORT: weekly Sprites API spec check.
#
#   check REPORT   Compare the published specs with sprites/spec/. On drift,
#                  write the Markdown report to REPORT and `drift=true` to
#                  $GITHUB_OUTPUT. Fails when the comparison could not be made.
#   issue REPORT   Open an issue with REPORT as its body, or update the one
#                  already open. Needs GH_TOKEN and GITHUB_REPOSITORY.
#
# REPORT holds text from outside this repository: pass it only as a file.
set -euo pipefail

usage() {
  echo "usage: scripts/sprites-drift.sh check|issue REPORT" >&2
  exit 2
}

[[ $# -eq 2 ]] || usage
cmd=$1
report=$2
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Exit status of `deno task spec:report` when the specs differ.
drift_status=10

case "$cmd" in
  check)
    status=0
    deno task --cwd "$root/sprites" spec:report > "$report" || status=$?

    case "$status" in
      0) drift=false ;;
      "$drift_status") drift=true ;;
      *)
        echo "::error title=Sprites spec check failed::The published specs could not be compared. This says nothing about drift; see the log."
        exit 1
        ;;
    esac
    if [ ! -s "$report" ]; then
      echo "::error title=Sprites spec check failed::The spec check printed no result."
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
    export ISSUE_TITLE="Sprites API spec changed"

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
