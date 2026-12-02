#!/usr/bin/env bash
set -euo pipefail
main=$(git rev-parse --verify --end-of-options 'refs/remotes/origin/main^{commit}')
if git merge-base --is-ancestor "$main" HEAD; then
  echo "Branch contains the current main ($main)."
else
  echo "::error::main advanced to $main; update this branch from main before merging."
  exit 1
fi
