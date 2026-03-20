---
name: openclaw-social-skills
description: Bilingual Douyin monitoring and auto-reply playbook for OpenClaw. Use when building or operating creator inbox automation, incremental scanning, message deduplication, and keyword-based auto replies.
---

# OpenClaw Social Skills

## Purpose

Provide an operational recipe for Douyin creator chat automation:

- Incremental conversation scanning (time-first, non-full-scan)
- Message extraction + sender detection by bubble position
- Absolute timestamp normalization
- SQLite persistence with idempotent inserts
- Immediate alerting + guarded auto-reply

## Quick Start

1. Install dependencies:

```bash
npm install
npx playwright install chromium
```

2. Prepare `.env` from `.env.example`.
3. Run login once for account profile:

```bash
node test_login.js
```

4. Start orchestrated service:

```bash
npm start
```

## Required Runtime Assumptions

- `user_data/<accountName>` exists and keeps login state.
- SQLite DB file is `data/app.db`.
- Browser path auto-fix is handled by `ConfigService`.

## Core Data Flow

1. Read conversation list (incremental candidates only).
2. Click each target conversation.
3. Scrape message bubbles from right pane:
   - bubble selector: `[class^="box-item-message-"]`
   - input selector: `[contenteditable="true"]`
4. Determine sender:
   - `x > midX` => `agent`
   - else => `customer`
5. Normalize time string to absolute unix timestamp.
6. Save message with `msg_uid` dedup.

## Alert & Auto-Reply Policy

- Alert: if latest message sender is `customer`, emit immediate warning + bridge notification.
- Auto-reply: trigger only when message content **equals** keyword.
- Idempotency: check `automated_reply_sent` before sending.

## Default Keyword Rules

- `内参` => `资料准备好了，但是这里发不出去，留下您的号码我加您尽快发给您吧！感谢！`
- `888` => `你好，留下您的号码，我拉您进群。若已经添加，请私信我一下～`
- `666` => `收到，资料已经准备好了，您留个联系方式吧。我加您发给您，若已经添加，请给我发个信息～`
- `999` => `报名线下活动对嘛，您留下您的号码，我帮您备注，给您先占个位置！`

## Notes

- Prefer time-based candidate selection over unread-based selection in multi-login scenarios.
- Keep a small redundancy window (top N conversations) to reduce missed events.

