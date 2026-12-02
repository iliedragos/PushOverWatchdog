#!/usr/bin/env bash
set -euo pipefail
: "${REPO:?Missing repository}" "${MAIN_SHA:?Missing main SHA}"
[[ "$MAIN_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 1
if [[ -n "${PR_NUMBER:-}" ]]; then
  [[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ ]] || exit 1
  heads=$(gh api "repos/$REPO/pulls/$PR_NUMBER" --jq 'select(.state == "open" and .base.ref == "main") | .head.sha')
else
  heads=$(gh api --paginate "repos/$REPO/pulls?state=open&base=main&per_page=100" --jq '.[].head.sha' | sort -u)
fi
failed=0
check_main() {
  local current
  if ! current=$(gh api "repos/$REPO/commits/main" --jq .sha); then
    echo "::error::Could not read the current main."
    return 1
  fi
  if [[ "$current" != "$MAIN_SHA" ]]; then
    echo "main moved to $current; the newer main run owns freshness updates."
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
  if check_main; then :; else
    rc=$?
    if [[ "$rc" == 1 ]]; then failed=$((failed + 1)); fi
    break
  fi
  if ! state=$(gh api "repos/$REPO/compare/$MAIN_SHA...$head" --jq .status); then
    echo "::warning::Could not compare $head with main."
    failed=$((failed + 1))
    continue
  fi
  case "$state" in
    behind|diverged) result=failure; description='main advanced; update this branch before merging' ;;
    ahead|identical) result=success; description='Branch contains the current main' ;;
    *)
      echo "::warning::Unexpected comparison state '$state' for $head."
      failed=$((failed + 1))
      continue ;;
  esac
  # Narrow the race between comparison and the informational status write.
  if check_main; then :; else
    rc=$?
    if [[ "$rc" == 1 ]]; then failed=$((failed + 1)); fi
    break
  fi
  if gh api -X POST "repos/$REPO/statuses/$head" -f state="$result" \
      -f context=main-freshness -f description="$description (${MAIN_SHA:0:12})" >/dev/null; then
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
