#!/bin/bash
# Start the next pending task (move to in_progress)
# Usage: ./start-task.sh [task_id]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASKS_FILE="$SCRIPT_DIR/tasks.json"

TASK_ID="$1"

# Check if already have in-progress task
IN_PROGRESS=$(jq '[.tasks[] | select(.status == "in_progress")] | length' "$TASKS_FILE")
if [ "$IN_PROGRESS" -gt 0 ]; then
    echo "Already have a task in progress:"
    jq -r '.tasks[] | select(.status == "in_progress") | "  → \(.description)"' "$TASKS_FILE"
    exit 1
fi

# If no task_id, get first pending (prioritize high priority)
if [ -z "$TASK_ID" ]; then
    TASK_ID=$(jq -r '[.tasks[] | select(.status == "pending")] | sort_by(.priority == "high" | not) | .[0].id' "$TASKS_FILE")
fi

if [ -z "$TASK_ID" ] || [ "$TASK_ID" == "null" ]; then
    echo "No pending tasks!"
    exit 0
fi

# Update status to in_progress
jq --arg id "$TASK_ID" \
   '(.tasks[] | select(.id == $id)) |= . + {"status": "in_progress"}' \
   "$TASKS_FILE" > "$TASKS_FILE.tmp" && mv "$TASKS_FILE.tmp" "$TASKS_FILE"

TASK=$(jq -r --arg id "$TASK_ID" '.tasks[] | select(.id == $id) | .description' "$TASKS_FILE")
echo "✓ Started: $TASK"
