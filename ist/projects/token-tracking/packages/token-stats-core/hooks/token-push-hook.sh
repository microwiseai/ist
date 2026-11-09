#!/bin/bash
# Token Push Hook - Push token stats every 15 minutes
# Add to ~/.claude/settings.json hooks.PostToolUse

INPUT=$(cat)
EVENT=$(echo "$INPUT" | jq -r '.hook_event_name // empty')
SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // empty')

# Only run on PostToolUse
if [ "$EVENT" != "PostToolUse" ]; then
  exit 0
fi

# Skip if no session ID
if [ -z "$SESSION_ID" ]; then
  exit 0
fi

# Get user ID from credentials or env
USER_ID="${USER_ID:-}"
if [ -z "$USER_ID" ] && [ -f ~/.ist/credentials.json ]; then
  USER_ID=$(jq -r '.userId // empty' ~/.ist/credentials.json 2>/dev/null)
fi

if [ -z "$USER_ID" ]; then
  # No user ID configured, skip
  exit 0
fi

# Run push-session in background (don't block Claude)
(token-stats push-session "$SESSION_ID" --user "$USER_ID" >/dev/null 2>&1) &

exit 0
