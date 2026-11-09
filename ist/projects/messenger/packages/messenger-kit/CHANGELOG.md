# Changelog

## Unreleased

- `basic-usage`: removed the `send --retry` section (imessenger 0.10.0 removes `--retry` / `--retry-interval`,
  owner decision 2026-11-09). The dialog section now says: exit 5 comes at once with nothing typed; handle the
  dialog, then send again yourself; never send again after exit 3 (`stuck` / `lost`). The "matches imessenger CLI
  0.9.0" line stays until 0.10.0 is released.
