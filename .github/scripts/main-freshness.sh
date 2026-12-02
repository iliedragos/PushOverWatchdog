#!/usr/bin/env bash
set -euo pipefail
: "${REPO:?Missing repository}"
# Every serialized run refreshes all open heads against main at execution time.
MAIN_SHA=$(gh api "repos/$REPO/commits/main" --jq .sha)
[[ "$MAIN_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 1
heads=$(gh api --paginate "repos/$REPO/pulls?state=open&base=main&per_page=100" |
  jq -r '.[] | select(.state == "open" and .base.ref == "main") | .head.sha' | sort -u)
failed=0
check_main() {
  local current
  if ! current=$(gh api "repos/$REPO/commits/main" --jq .sha); then
    echo "::error::Could not read the current main."
    return 1
  fi
  if [[ "$current" != "$MAIN_SHA" ]]; then
    echo "main moved to $current; the next serialized run refreshes all heads."
    return 2
  fi
}
while IFS= read -r head; do
  [[ -n "$head" ]] || continue
  if [[ ! "$head" =~ ^[0-9a-f]{40}$ ]]; then
    echo '::error::Unexpected pull request head SHA.'
    failed=$((failed + 1))
    continue
  fi
  if ! state=$(gh api "repos/$REPO/compare/$MAIN_SHA...$head" --jq .status); then
    echo "::warning::Could not compare $head with main."
    failed=$((failed + 1))
    continue
  fi
  case "$state" in
    behind|diverged) result=failure; description='Last comparison: update branch from main' ;;
    ahead|identical) result=success; description='Last comparison: branch contains main' ;;
    *)
      echo "::warning::Unexpected comparison state '$state' for $head."
      failed=$((failed + 1))
      continue ;;
  esac
  # Combined status returns the latest status per context, not its write history.
  # Avoid consuming the per-SHA/context write limit for unchanged results.
  if ! unchanged=$(gh api --paginate "repos/$REPO/commits/$head/status?per_page=100" |
      jq -r --arg state "$result" --arg description "$description" \
        '.statuses[] | select(.context == "main-freshness" and .state == $state and .description == $description) | .context'); then
    echo "::warning::Could not read the status of $head."
    failed=$((failed + 1))
    continue
  fi
  if check_main; then :; else
    rc=$?
    if [[ "$rc" == 1 ]]; then failed=$((failed + 1)); fi
    break
  fi
  if [[ "$unchanged" == 'main-freshness' ]]; then
    echo "Unchanged $head: $result ($state)."
    continue
  fi
  if gh api -X POST "repos/$REPO/statuses/$head" -f state="$result" \
      -f context=main-freshness -f description="$description" >/dev/null; then
    echo "Marked $head: $result ($state)."
  else
    echo "::warning::Could not set the status of $head."
    failed=$((failed + 1))
  fi
done <<< "$heads"
if (( failed > 0 )); then
  echo "::error::$failed freshness check(s) failed."
  exit 1
fi
