# @ist/tda-kit

Top-Down Agent (TDA) kit for CLI agent sessions (Claude Code, Cursor, …).

## Overview

TDA is a Manager/Worker pattern for orchestrating multiple CLI agent sessions (Claude Code, Cursor, …):

- **Manager**: Delegates work, monitors workers, makes architectural decisions
- **Worker**: Executes tasks autonomously, reports back to manager

## Installation

```bash
skit install @ist/tda-kit
```

## Components

### Profiles

- `tda-manager` - Manager role profile for delegating and monitoring
- `tda-worker` - Worker role profile for task execution

### Prompts

- `session-start` - Checklist to run at beginning of every session
- `manager-setup` - Guide for setting up manager session monitoring
- `worker-management` - Worker creation, task assignment, monitoring guide
- `when-to-qa` - Guidelines for when to request QA analysis

## Usage

### As Manager

```bash
itda start my-mgr -w /path/to/project
```

### As Worker

```bash
itda start my-mgr-w1 --worker-of my-mgr -w /path/to/repo
```

`itda start` creates and launches the session (detached); for a worker it also records
`istate manager`. Without `-w` a worker inherits the manager's workspace, and from inside a
manager session `--worker-of` defaults to that manager (to create a manager from there, pass
`--manager -w <path>`). Equivalent manual form:
`isesh start <name> -p tda-worker -w <repo> -d` + `istate set manager <mgr> --session <name>`.

## Architecture

```
Manager Session
├── Worker 1 (frontend)
├── Worker 2 (backend)
└── Worker 3 (tests)
```

The manager coordinates work across workers, handles permissions, and makes high-level decisions.
