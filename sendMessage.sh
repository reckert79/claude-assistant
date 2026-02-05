#!/bin/bash
CHAT_ID="$1"
MESSAGE="$2"

if [ -z "$CHAT_ID" ] || [ -z "$MESSAGE" ]; then
  echo "Usage: ./sendMessage.sh <chat_id> <message>"
  exit 1
fi

CLEAN_MESSAGE=$(echo "$MESSAGE" | sed "s/[\"']//g")

osascript <<SCRIPT
tell application "Messages"
  set targetChat to missing value
  repeat with c in chats
    if id of c contains "$CHAT_ID" then
      set targetChat to c
      exit repeat
    end if
  end repeat
  if targetChat is not missing value then
    send "$CLEAN_MESSAGE" to targetChat
    return "sent"
  else
    try
      send "$CLEAN_MESSAGE" to buddy "$CHAT_ID"
      return "sent"
    end try
  end if
end tell
SCRIPT
