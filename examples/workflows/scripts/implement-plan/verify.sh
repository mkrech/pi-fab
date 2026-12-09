# verify of the Fabro port: merge in the base in one step like Fabro, then build, lint and tests.
# Fabro merges origin/main and leaves conflicts in the worktree; here the local base branch is
# merged in and aborted on conflicts (fixup resolves them) so no conflict state is committed.
set -e
base=$PI_FAB_BASE_BRANCH
if [ -n "$base" ] && ! git merge-base --is-ancestor "$base" HEAD; then
  if ! git -c user.name=pi-fab -c user.email=pi-fab@localhost merge --no-edit --no-stat -m 'pi-fab: merge in base branch' "$base" 2>&1; then
    echo "Conflicts while merging in $base:"
    git diff --name-only --diff-filter=U
    git merge --abort
    echo "FAIL: conflicts with $base, see files above"
    exit 1
  fi
fi
if [ -f .board/build.sh ]; then sh .board/build.sh 2>&1; fi
if [ -f .board/lint.sh ]; then sh .board/lint.sh 2>&1; fi
sh .board/check.sh 2>&1
