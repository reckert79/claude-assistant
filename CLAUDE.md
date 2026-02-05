# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Claude iMessage Assistant - A Node.js application that integrates with macOS Messages app and the Anthropic Claude API to provide an intelligent conversational assistant via iMessage.

## Commands

```bash
# Install dependencies
npm install

# Run the application (use latest version)
node assistant-v5.js

# Run with logging
node assistant-v5.js 2>&1 | tee output.log
```

## Environment Setup

Requires `.env` file with:
```
ANTHROPIC_API_KEY=your_api_key_here
```

## Architecture

**Core Flow:**
1. Polls macOS Messages SQLite database (`~/Library/Messages/chat.db`) every 5 seconds
2. Processes new incoming iMessages
3. Sends messages to Claude API with tool definitions
4. Executes tool calls (reminders, calendar, weather, web search, etc.)
5. Sends responses back via AppleScript

**Key Components:**
- **Message Polling**: Event-driven loop reading from Messages SQLite database (read-only mode)
- **Conversation History**: Per-user conversation state stored in Map, limited to recent messages for token management
- **Tool System**: 14+ tools including system control (reminders, notes, calendar), information retrieval (weather, file search), and travel search (Airbnb, flights, hotels)
- **Execution Methods**: AppleScript for macOS apps, shell commands for utilities, Playwright for web automation

**Version History:**
- `assistant.js` - Basic implementation
- `assistant-v2.js` - Enhanced version
- `assistant-v3.js` - Tool support added
- `assistant-v4.js` - Clipboard support
- `assistant-v5.js` - Travel & web search (current)

## Tech Stack

- Node.js with CommonJS modules
- Anthropic Claude API (claude-sonnet-4-20250514)
- SQLite3 for Messages database access
- Playwright for browser automation
- AppleScript for macOS integration

## MODEL REQUIREMENTS

**CRITICAL: This assistant MUST ALWAYS use Opus models ONLY.**

- ✅ REQUIRED: Use model alias "opus" (NOT version-specific strings like "claude-opus-4-20250514")
- ❌ FORBIDDEN: Never use sonnet, haiku, opusplan, or any model that auto-switches
- The "opus" alias automatically points to the latest opus model available
- This ensures maximum intelligence and capability for the assistant at all times
- When Anthropic releases new opus versions, the alias auto-updates to use them

**Configuration Details:**
- ANTHROPIC_API_KEY should be REMOVED from .env (use Claude Code subscription auth)
- Both query() calls in assistant-v10.ts MUST pass `model: "opus"` explicitly
- Verify model usage periodically in ~/.claude/stats-cache.json
- If stats show sonnet usage, it means the model parameter is being ignored or overridden

**NEVER use fallback_model in SDK options:**
- Do NOT set `fallback_model` parameter in query() calls
- If opus is overloaded or rate-limited, fail fast - do not silently downgrade to sonnet
- Silent downgrades cause "dumb" responses and are hard to debug
- Better to get an error than to run on a weaker model without knowing
