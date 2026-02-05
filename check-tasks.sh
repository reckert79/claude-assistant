#!/bin/bash
# Task Queue Checker for PANGSERVE
# Checks tasks.json and processes pending tasks

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASKS_FILE="$SCRIPT_DIR/tasks.json"

# Check if tasks file exists
if [ ! -f "$TASKS_FILE" ]; then
    echo "No tasks.json found"
    exit 0
fi

# Update last_checked timestamp
jq --arg ts "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" '.metadata.last_checked = $ts' "$TASKS_FILE" > "$TASKS_FILE.tmp" && mv "$TASKS_FILE.tmp" "$TASKS_FILE"

# Count tasks by status
PENDING=$(jq '[.tasks[] | select(.status == "pending")] | length' "$TASKS_FILE")
IN_PROGRESS=$(jq '[.tasks[] | select(.status == "in_progress")] | length' "$TASKS_FILE")
COMPLETED=$(jq '.metadata.total_completed' "$TASKS_FILE")

echo "=== TASK QUEUE STATUS ==="
echo "Pending: $PENDING"
echo "In Progress: $IN_PROGRESS"
echo "Completed: $COMPLETED"

if [ "$IN_PROGRESS" -gt 0 ]; then
    echo ""
    echo "Current task:"
    jq -r '.tasks[] | select(.status == "in_progress") | "  → \(.description)"' "$TASKS_FILE"
fi

if [ "$PENDING" -gt 0 ]; then
    echo ""
    echo "Next up:"
    jq -r '.tasks[] | select(.status == "pending") | "  • \(.description)"' "$TASKS_FILE" | head -3
fi
