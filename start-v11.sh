#!/bin/bash
# Pangserve v11 Launcher - Bun + TypeScript

export PATH="$HOME/.bun/bin:$PATH"

cd /Users/mini/claude-assistant

echo "Starting Pangserve v11 (Bun + TypeScript)..."
bun run assistant-v11.ts
