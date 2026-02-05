#!/bin/bash
# restart.sh - Restart Pangserve daemon
# Pang can call this after updating code

cd ~/claude-assistant

# Compile TypeScript if source was modified
echo "Compiling TypeScript..."
export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH
npx tsc

# Send SIGTERM first so the process can save state gracefully
echo "Sending SIGTERM to save state..."
pkill -TERM -f 'node.*assistant-v1' 2>/dev/null
sleep 2

# Then force kill anything remaining
echo "Stopping all assistant instances..."
pkill -9 -f 'node.*assistant-v1' 2>/dev/null
pkill -9 -f 'node.*assistant-v2' 2>/dev/null
sleep 1

# Double-check they are all dead
remaining=$(pgrep -f 'node.*assistant-v1' 2>/dev/null)
if [ -n "$remaining" ]; then
    echo "$remaining" | xargs kill -9 2>/dev/null
    sleep 1
fi

# Try launchctl first, fall back to direct launch
PLIST=~/Library/LaunchAgents/com.claude.assistant.plist
if [ -f "$PLIST" ]; then
    echo "Restarting via launchctl..."
    launchctl unload "$PLIST" 2>/dev/null
    sleep 1
    launchctl load "$PLIST"
    echo "Restart complete via launchctl."
else
    echo "No LaunchAgent found, starting directly..."
    nohup node ~/claude-assistant/dist/assistant-v12.js >> ~/claude-assistant/output.log 2>&1 &
    echo "Started with PID $!"
fi

echo "Check output.log for status."
