#!/bin/bash
# send-sms.sh - CLI for sending iMessages
# Usage: ./send-sms.sh "+1234567890" "message text"
# Or: ./send-sms.sh "chat;+;chat123456" "message text"

RECIPIENT="$1"
MESSAGE="$2"

if [ -z "$RECIPIENT" ] || [ -z "$MESSAGE" ]; then
  echo "Usage: send-sms.sh <recipient> <message>"
  exit 1
fi

# Clean the message - remove problematic characters for AppleScript
CLEAN_MESSAGE=$(echo "$MESSAGE" | sed 's/["\\]//g' | sed "s/'//g")

# Create AppleScript
SCRIPT=$(cat <<EOF
tell application "Messages"
  repeat with c in chats
    if id of c contains "$RECIPIENT" then
      send "$CLEAN_MESSAGE" to c
      return "sent to chat"
    end if
  end repeat

  try
    send "$CLEAN_MESSAGE" to buddy "$RECIPIENT"
    return "sent to buddy"
  end try

  return "failed"
end tell
EOF
)

echo "$SCRIPT" > /tmp/send_sms_temp.scpt
RESULT=$(osascript /tmp/send_sms_temp.scpt 2>&1)
echo "$RESULT"
