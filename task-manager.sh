#!/bin/bash
# Task Queue Manager for PANGSERVE
# Usage: ./task-manager.sh [command] [args]

TASKS_FILE="/Users/mini/claude-assistant/tasks.json"

# Ensure jq is available
if ! command -v jq &> /dev/null; then
    echo "Error: jq is required but not installed"
    exit 1
fi

# Initialize tasks file if it doesn't exist
init_tasks() {
    if [ ! -f "$TASKS_FILE" ]; then
        cat > "$TASKS_FILE" << 'EOF'
{
  "tasks": [],
  "metadata": {
    "version": "1.0",
    "last_checked": null,
    "total_completed": 0
  }
}
EOF
        echo "Initialized new tasks.json"
    fi
}

# Add a new task
add_task() {
    local description="$1"
    local priority="${2:-normal}"
    local created_by="${3:-user}"
    
    if [ -z "$description" ]; then
        echo "Error: Task description required"
        return 1
    fi
    
    local task_id="task_$(date +%s)"
    local created_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
    
    local new_task=$(jq -n \
        --arg id "$task_id" \
        --arg desc "$description" \
        --arg priority "$priority" \
        --arg created "$created_at" \
        --arg by "$created_by" \
        '{
            id: $id,
            description: $desc,
            status: "pending",
            priority: $priority,
            created_at: $created,
            created_by: $by,
            completed_at: null,
            notes: null
        }')
    
    jq --argjson task "$new_task" '.tasks += [$task]' "$TASKS_FILE" > "${TASKS_FILE}.tmp" && mv "${TASKS_FILE}.tmp" "$TASKS_FILE"
    echo "Added task: $description (ID: $task_id)"
}

# List tasks (optionally filter by status)
list_tasks() {
    local status_filter="$1"
    
    if [ -n "$status_filter" ]; then
        jq -r --arg status "$status_filter" '.tasks[] | select(.status == $status) | "[\(.status)] \(.id): \(.description)"' "$TASKS_FILE"
    else
        jq -r '.tasks[] | "[\(.status)] \(.id): \(.description)"' "$TASKS_FILE"
    fi
}

# Get next pending task
next_task() {
    jq -r '.tasks[] | select(.status == "pending") | "\(.id): \(.description)"' "$TASKS_FILE" | head -1
}

# Mark task as in progress
start_task() {
    local task_id="$1"
    jq --arg id "$task_id" '(.tasks[] | select(.id == $id)).status = "in_progress"' "$TASKS_FILE" > "${TASKS_FILE}.tmp" && mv "${TASKS_FILE}.tmp" "$TASKS_FILE"
    echo "Started task: $task_id"
}

# Complete a task
complete_task() {
    local task_id="$1"
    local notes="$2"
    local completed_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
    
    jq --arg id "$task_id" --arg completed "$completed_at" --arg notes "$notes" '
        (.tasks[] | select(.id == $id)) |= (
            .status = "done" |
            .completed_at = $completed |
            .notes = (if $notes == "" then null else $notes end)
        ) |
        .metadata.total_completed += 1
    ' "$TASKS_FILE" > "${TASKS_FILE}.tmp" && mv "${TASKS_FILE}.tmp" "$TASKS_FILE"
    echo "Completed task: $task_id"
}

# Update last checked timestamp
update_checked() {
    local checked_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
    jq --arg checked "$checked_at" '.metadata.last_checked = $checked' "$TASKS_FILE" > "${TASKS_FILE}.tmp" && mv "${TASKS_FILE}.tmp" "$TASKS_FILE"
}

# Show summary
summary() {
    local pending=$(jq '[.tasks[] | select(.status == "pending")] | length' "$TASKS_FILE")
    local in_progress=$(jq '[.tasks[] | select(.status == "in_progress")] | length' "$TASKS_FILE")
    local done=$(jq '[.tasks[] | select(.status == "done")] | length' "$TASKS_FILE")
    local total=$(jq '.metadata.total_completed' "$TASKS_FILE")
    
    echo "Task Queue Summary:"
    echo "  Pending: $pending"
    echo "  In Progress: $in_progress"
    echo "  Done: $done"
    echo "  Total Completed (all time): $total"
}

# Main command handler
case "$1" in
    init)
        init_tasks
        ;;
    add)
        shift
        add_task "$@"
        ;;
    list)
        list_tasks "$2"
        ;;
    next)
        next_task
        ;;
    start)
        start_task "$2"
        ;;
    complete|done)
        complete_task "$2" "$3"
        ;;
    summary|status)
        summary
        ;;
    check)
        update_checked
        echo "Updated last_checked timestamp"
        ;;
    *)
        echo "Task Queue Manager"
        echo "Usage: $0 <command> [args]"
        echo ""
        echo "Commands:"
        echo "  init              - Initialize tasks.json"
        echo "  add <desc> [pri]  - Add a new task"
        echo "  list [status]     - List tasks (optional: pending/in_progress/done)"
        echo "  next              - Show next pending task"
        echo "  start <id>        - Mark task as in progress"
        echo "  complete <id>     - Mark task as done"
        echo "  summary           - Show task summary"
        echo "  check             - Update last checked timestamp"
        ;;
esac
