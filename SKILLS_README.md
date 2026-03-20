# Social Skills — 使用指南

## 目录

- [项目简介](#项目简介)
- [前置准备](#前置准备)
- [启动服务](#启动服务)
- [接口概览](#接口概览)
- [账号登录（首次使用）](#账号登录首次使用)
- [在 Dify 中配置为自定义工具](#在-dify-中配置为自定义工具)

---

## 项目简介

Social Skills 是一个基于 Playwright 的本地自动化服务，通过 REST API 控制抖音（Douyin）实现：

- **视频发布**：上传本地视频文件并填写标题发布
- **私信读取**：抓取最新私信列表，以 JSON 返回

---

## 前置准备

```bash
# 1. 安装依赖
npm install

# 2. 安装 Playwright 浏览器内核（仅需一次）
npx playwright install chromium
```

目录结构确认：

```
social-skills/
├── auth/           # 自动创建，存放各账号登录态
├── src/
│   ├── app.js
│   └── drivers/
│       ├── BaseDriver.js
│       ├── DouyinDriver.js
├── user_data/      # 自动创建：每个账号独立的 Chrome profile（Cookie/缓存/IndexedDB 自动持久化）
├── openapi.yaml    # 启动后自动生成
└── package.json
```

---

## 启动服务

```bash
npm start
```

服务启动后：

| 地址 | 说明 |
|---|---|
| `http://localhost:3000` | API 根路径 |
| `http://localhost:3000/docs` | Swagger UI 交互文档 |
| `openapi.yaml`（根目录） | 启动时自动导出，供 Dify 导入 |

---

## 接口概览

### POST `/:platform/publish` — 发布视频

**路径参数**

| 参数 | 取值 |
|---|---|
| `platform` | `douyin` |

**请求体（JSON）**

```json
{
  "accountName": "my_account",
  "videoPath": "/Users/yourname/videos/demo.mp4",
  "title": "今日分享：#生活 #日常"
}
```

**成功响应**

```json
{
  "success": true,
  "message": "Video published to douyin successfully."
}
```

---

### GET `/:platform/messages` — 获取私信

**路径参数**

| 参数 | 取值 |
|---|---|
| `platform` | `douyin` |

**查询参数**

| 参数 | 说明 |
|---|---|
| `accountName` | 账号标识 |

**示例请求**

```
GET http://localhost:3000/douyin/messages?accountName=my_account
```

**成功响应**

```json
{
  "platform": "douyin",
  "accountName": "my_account",
  "messages": [
    { "sender": "用户A", "content": "你好！", "time": "10:30" },
    { "sender": "用户B", "content": "请问有合作吗？", "time": "09:15" }
  ]
}
```

---

## 账号登录（首次使用）

每个账号在调用 publish / messages 之前，需要先执行一次登录保存 session：

```js
// scripts/login.js（示例）
const DouyinDriver = require('./src/drivers/DouyinDriver');

(async () => {
  const driver = new DouyinDriver();
  await driver.login('my_account'); // 浏览器将弹出，扫码后自动保存
  await driver.close();
})();
```

```bash
node scripts/login.js
```

登录成功后，登录态会自动持久化到 `user_data/my_account/`（Chrome profile 目录），后续调用 API 时直接复用，无需重复登录。

---

## 在 Dify 中配置为自定义工具

### 第一步：获取 OpenAPI 规范

启动服务后，根目录会生成 `openapi.yaml`。

### 第二步：在 Dify 创建自定义工具

1. 进入 **Dify 控制台** → 左侧菜单 **工具** → **自定义工具** → **创建工具**
2. 选择 **导入 OpenAPI Schema**
3. 将 `openapi.yaml` 的内容粘贴进去（或上传文件），点击解析
4. 确认工具名称为 `Social Skills API`，两个接口会自动识别

### 第三步：配置服务器地址

在工具配置页将 Server URL 改为你的实际地址：

- **本地开发**：`http://localhost:3000`
- **内网部署**：`http://192.168.x.x:3000`
- **公网部署**（推荐用 Nginx 反代 + HTTPS）：`https://your-domain.com`

> **注意**：Dify Cloud 版本的 Agent 无法访问 `localhost`，需要将服务部署到公网或使用内网穿透（如 frp、ngrok）。

### 第四步：在 Agent 中调用

在 Dify 的 Agent 或 Chatflow 中添加工具后，即可用自然语言触发：

```
帮我用账号 my_account 发布视频 /videos/demo.mp4，标题是"周末生活记录"
```

Agent 将自动调用 `POST /douyin/publish` 完成发布。

---

## 常见问题

**Q: 登录 session 失效怎么办？**
A: 删除 `user_data/<accountName>/` 后重新执行登录脚本即可。

**Q: 发布时卡在上传步骤？**
A: 抖音偶发上传超时，可在 `DouyinDriver.js` 中将 `waitForSelector` 的 timeout 从 `120_000` 调大，或检查本地网络。

**Q: Selector 失效（页面改版）？**
A: 运行 `PWDEBUG=1 node scripts/login.js` 打开 Playwright Inspector，实时审查元素找到新 selector 后更新对应 Driver 文件。
