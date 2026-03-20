---
name: claude-code-social-skills
description: Claude Code skill for Douyin creator inbox operations. Use when running end-to-end chat monitoring, robust virtual-list clicking, absolute time parsing, SQLite dedup storage, and rule-based auto-reply with idempotency checks.
---

# Claude Code Social Skills

## What This Skill Covers

- Start and operate the Douyin monitoring stack
- Validate browser/profile prerequisites
- Run incremental scans (time-first)
- Persist messages idempotently
- Trigger customer-message alerts
- Execute keyword auto-replies safely (exact-match only)

## Command Playbook

### 1) Service lifecycle

```bash
npm start
```

API-only mode:

```bash
node src/app.js
```

### 2) Account login bootstrap

```bash
node test_login.js
```

### 3) Monitor verification

```bash
node test_monitor.js
```

## Operational Rules

### Incremental scan strategy

- Use conversation list time to select candidates.
- Avoid full-history scans each cycle.
- Add small redundancy (`top N`) to reduce misses.

### Sender classification

- Bubble selector: `[class^="box-item-message-"]`
- Compute `midX` from detail pane box.
- `bubble.x > midX` => `agent`; otherwise `customer`.

### Time normalization (must be absolute)

Normalize these formats to unix ms:

- `HH:mm`
- `MM-DD`
- `YYYY-MM-DD`
- `昨天 HH:mm`
- `星期X HH:mm`
- `周X HH:mm`

For weekday format, map to the most recent matching weekday.

### Persistence and idempotency

- Save message UID hash: `sha1(conversation_key + user_id + content + timestamp)`.
- Insert with `INSERT OR IGNORE`.
- Before auto-reply, ensure target message row is not already marked as handled.

### Auto-reply triggers (exact match only)

- `内参`
- `888`
- `666`
- `999`

## Troubleshooting Checklist

- Profile lock / browser not launching: ensure no stale Chromium process uses `user_data/my_account`.
- Empty list: wait and retry with category tab switching.
- Click timeouts in virtual list: scroll then click visible marked rows only.
- Missing message time: fallback to centered timeline marker before bubble.

