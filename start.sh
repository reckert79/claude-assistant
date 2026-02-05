#!/bin/bash
export PATH=/opt/homebrew/bin:/usr/local/bin:~/.local/bin:/usr/bin:/bin:$PATH
export ANTHROPIC_API_KEY=$(grep ANTHROPIC_API_KEY ~/claude-assistant/.env | cut -d= -f2)
cd ~/claude-assistant
exec node dist/assistant-v12.js
