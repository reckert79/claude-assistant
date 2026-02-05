#!/bin/bash
# Mark a task as complete
# Usage: ./complete-task.sh [task_id] [result_notes]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASKS_FILE="$SCRIPT_DIR/tasks.json"

TASK_ID="$1"
RESULT="${2:-completed}"
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

# If no task_id provided, complete the first in_progress task
if [ -z "$TASK_ID" ]; then
    TASK_ID=$(jq -r '.tasks[] | select(.status == "in_progress") | .id' "$TASKS_FILE" | head -1)
fi

if [ -z "$TASK_ID" ] || [ "$TASK_ID" == "null" ]; then
    echo "No task to complete!"
    exit 1
fi

# Update task status and increment counter
jq --arg id "$TASK_ID" \
   --arg ts "$TIMESTAMP" \
   --arg result "$RESULT" \
   '(.tasks[] | select(.id == $id)) |= . + {"status": "completed", "completed_at": $ts, "notes": (.notes + " | Result: " + $result)} |
    .metadata.total_completed += 1' \
   "$TASKS_FILE" > "$TASKS_FILE.tmp" && mv "$TASKS_FILE.tmp" "$TASKS_FILE"

echo "✓ Task completed: $TASK_ID"
