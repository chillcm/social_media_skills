# Social Skills Shareable Packs

This directory contains reusable skill packs for:

- OpenClaw
- Claude Code

---

## 中文说明

你可以直接把 `skills/` 整个目录发给他人使用。

- `openclaw-social-skills/`：OpenClaw 风格配置（含 `skill.yaml`）
- `claude-code-social-skills/`：Claude Code 指令技能包（含 `SKILL.md`）

推荐分发前执行：

```bash
npm install
npx playwright install chromium
```

并提醒使用者配置：

- `.env`（参考 `.env.example`）
- `user_data/<accountName>` 登录态

---

## English

You can share the whole `skills/` folder directly.

- `openclaw-social-skills/`: OpenClaw-oriented package (`skill.yaml`)
- `claude-code-social-skills/`: Claude Code skill package (`SKILL.md`)

Recommended preflight:

```bash
npm install
npx playwright install chromium
```

And ask users to prepare:

- `.env` (based on `.env.example`)
- login state under `user_data/<accountName>`

