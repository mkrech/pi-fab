# Checks the result of write_plan (create-plan and create-plan-from-task):
# - exactly one plan.md was created or changed and is not empty
# - .board/build.sh and .board/check.sh are present; check scripts that already existed are unchanged
# - build.sh and lint.sh run green on the current state, check.sh with PI_FAB_ALLOW_NO_TESTS=1
#   (otherwise the preflight checks of implement-plan fail immediately)
# - otherwise only GLOSSARY.md, ADRs under docs/adr/ and new check scripts were changed
base=$PI_FAB_BASE_BRANCH
changed=$(git diff --name-only "$base"...HEAD)
fail=0

plans=$(printf '%s\n' "$changed" | grep -E '(^|/)plan[.]md$' || true)
count=$(printf '%s\n' "$plans" | grep -c . || true)
plan=$plans
if [ "$count" -eq 0 ]; then
  echo 'FAIL: no plan.md created or changed'
  fail=1
elif [ "$count" -gt 1 ]; then
  echo 'FAIL: several plan.md changed, expected exactly one:'
  echo "$plans"
  fail=1
elif [ ! -s "$plan" ]; then
  echo "FAIL: $plan is empty"
  fail=1
fi

for f in check build; do
  if [ ! -f ".board/$f.sh" ]; then echo "FAIL: .board/$f.sh missing (create it, see section Creating checks)"; fail=1; fi
done
for f in .board/check.sh .board/build.sh .board/lint.sh; do
  if git cat-file -e "$base:$f" 2>/dev/null && printf '%s\n' "$changed" | grep -q -x -F "$f"; then
    echo "FAIL: $f already existed, it must not be changed"
    fail=1
  fi
done

other=$(printf '%s\n' "$changed" | grep -v -E '(^|/)plan[.]md$' | grep -v -E '^(GLOSSARY[.]md|docs/adr/|[.]board/(check|build|lint)[.]sh$)' || true)
if [ -n "$other" ]; then
  echo 'FAIL: the plan run may only create plan.md, GLOSSARY.md, docs/adr/ and missing .board/check.sh, build.sh, lint.sh; also changed:'
  echo "$other"
  fail=1
fi

for f in build lint; do
  if [ -f ".board/$f.sh" ] && ! sh ".board/$f.sh" >/dev/null 2>&1; then
    echo "FAIL: .board/$f.sh is red on the current state (the preflight of implement-plan would fail immediately)"
    fail=1
  fi
done
if [ -f .board/check.sh ] && ! PI_FAB_ALLOW_NO_TESTS=1 sh .board/check.sh >/dev/null 2>&1; then
  echo 'FAIL: .board/check.sh is red with PI_FAB_ALLOW_NO_TESTS=1'
  fail=1
fi

if [ $fail = 1 ]; then exit 1; fi
echo "OK: $plan"
wc -l "$plan"
ls .board/*.sh
