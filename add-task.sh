#!/bin/bash
# Add a task to the queue
# Usage: ./add-task.sh "task description" [priority] [notes]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASKS_FILE="$SCRIPT_DIR/tasks.json"

if [ -z "$1" ]; then
    echo "Usage: ./add-task.sh \"task description\" [priority] [notes]"
    exit 1
fi

DESCRIPTION="$1"
PRIORITY="${2:-normal}"
NOTES="${3:-}"
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
ID="task_$(date +%s)"

# Add task to array
jq --arg desc "$DESCRIPTION" \
   --arg pri "$PRIORITY" \
   --arg ts "$TIMESTAMP" \
   --arg id "$ID" \
   --arg notes "$NOTES" \
   '.tasks += [{
     "id": $id,
     "description": $desc,
     "status": "pending",
     "priority": $pri,
     "created_at": $ts,
     "created_by": "user",
     "completed_at": null,
     "notes": $notes
   }]' "$TASKS_FILE" > "$TASKS_FILE.tmp" && mv "$TASKS_FILE.tmp" "$TASKS_FILE"

echo "✓ Task added: $DESCRIPTION"
