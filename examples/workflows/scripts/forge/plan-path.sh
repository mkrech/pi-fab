# Finds the plan.md the plan run created or changed and puts its path into the context as
# plan_path (routing JSON, output_schema="routing"), e.g. for inputs.plan of implement-plan.
base=$PI_FAB_BASE_BRANCH
plans=$(git diff --name-only "$base"...HEAD | grep -E '(^|/)plan[.]md$')
count=$(printf '%s\n' "$plans" | grep -c . || true)
if [ "$count" -eq 0 ]; then
  echo "FAIL: no plan.md created or changed on the run branch"
  exit 1
fi
if [ "$count" -gt 1 ]; then
  echo "FAIL: several plan.md changed on the run branch, expected exactly one:"
  echo "$plans"
  exit 1
fi
echo "Plan: $plans"
node -e 'console.log(JSON.stringify({ outcome: "succeeded", context_updates: { plan_path: process.argv[1] } }))' "$plans"
