# @ist/cli-prompt-inject

## Purpose
Inject system prompts into AI CLI sessions. After a CLI session starts and becomes ready, send the system prompt text as the first message.

## Design

### CLI-specific behavior
- **claude**: Skip injection (handled via --system-prompt CLI arg)
- **cursor/codex/gemini**: Wait for CLI ready state, then send prompt as first message

### Ready Detection
Poll tmux pane capture to detect when CLI is in input-ready state.
Each CLI has its own ready pattern (regex).

### Dependencies
- @ist/basic-messenger: tmux sendKeys() for safe special character handling

## Future
- Add more CLI types as needed
- Refine ready patterns based on real-world testing
