'use strict';

const path = require('path');
const fs = require('fs');
const Fastify = require('fastify');
const swagger = require('@fastify/swagger');
const swaggerUi = require('@fastify/swagger-ui');

const ConfigService = require('./services/ConfigService');
const config = ConfigService.instance.init();

// ── Driver 注册表 ────────────────────────────────────────────────────────────
// 新增平台时，在这里追加一行即可
const DRIVERS = {
  douyin: () => require('./drivers/DouyinDriver'),
};

const SUPPORTED_PLATFORMS = Object.keys(DRIVERS);

// ── Fastify 实例 ─────────────────────────────────────────────────────────────
const app = Fastify({ logger: { level: config.logLevel } });

// ── Swagger / OpenAPI ────────────────────────────────────────────────────────
app.register(swagger, {
  openapi: {
    openapi: '3.0.3',
    info: {
      title: 'Social Skills API',
      description: '通过 REST API 控制抖音、视频号等平台的内容发布与消息读取',
      version: '1.0.0',
    },
    servers: [{ url: 'http://localhost:3000', description: 'Local' }],
    tags: [
      { name: 'publish', description: '内容发布' },
      { name: 'messages', description: '私信 / 消息' },
    ],
  },
});

app.register(swaggerUi, {
  routePrefix: '/docs',
  uiConfig: { docExpansion: 'list' },
});

// ── 共用 Schema ──────────────────────────────────────────────────────────────
const platformParam = {
  type: 'string',
  enum: SUPPORTED_PLATFORMS,
  description: '目标平台（douyin）',
};

const errorSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
  },
};

// ── 工具函数：实例化 Driver ───────────────────────────────────────────────────
function createDriver(platform) {
  if (!DRIVERS[platform]) {
    const err = new Error(`Unsupported platform: ${platform}`);
    err.statusCode = 400;
    throw err;
  }
  const DriverClass = DRIVERS[platform]();
  return new DriverClass();
}

// ── POST /:platform/publish ──────────────────────────────────────────────────
app.post('/:platform/publish', {
  schema: {
    tags: ['publish'],
    summary: '发布视频到指定平台',
    params: {
      type: 'object',
      properties: { platform: platformParam },
      required: ['platform'],
    },
    body: {
      type: 'object',
      required: ['accountName', 'videoPath', 'title'],
      properties: {
        accountName: {
          type: 'string',
          description: '账号标识（对应 user_data/<accountName>/ 持久化 profile）',
        },
        videoPath: {
          type: 'string',
          description: '待上传视频的本地绝对路径',
        },
        title: {
          type: 'string',
          description: '视频标题',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          message: { type: 'string' },
        },
      },
      400: errorSchema,
      500: errorSchema,
    },
  },
}, async (request, reply) => {
  const { platform } = request.params;
  const { accountName, videoPath, title } = request.body;

  const driver = createDriver(platform);
  try {
    await driver.publish(accountName, videoPath, title);
    return { success: true, message: `Video published to ${platform} successfully.` };
  } catch (err) {
    request.log.error(err);
    reply.status(500).send({ error: err.message });
  } finally {
    await driver.close().catch(() => {});
  }
});

// ── GET /:platform/messages ──────────────────────────────────────────────────
app.get('/:platform/messages', {
  schema: {
    tags: ['messages'],
    summary: '获取指定平台的最新私信列表',
    params: {
      type: 'object',
      properties: { platform: platformParam },
      required: ['platform'],
    },
    querystring: {
      type: 'object',
      required: ['accountName'],
      properties: {
        accountName: {
          type: 'string',
          description: '账号标识（对应 user_data/<accountName>/ 持久化 profile）',
        },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          platform: { type: 'string' },
          accountName: { type: 'string' },
          messages: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sender: { type: 'string' },
                content: { type: 'string' },
                time: { type: 'string' },
              },
            },
          },
        },
      },
      400: errorSchema,
      500: errorSchema,
    },
  },
}, async (request, reply) => {
  const { platform } = request.params;
  const { accountName } = request.query;

  const driver = createDriver(platform);
  try {
    const messages = await driver.getMessages(accountName);
    return { platform, accountName, messages };
  } catch (err) {
    request.log.error(err);
    reply.status(500).send({ error: err.message });
  } finally {
    await driver.close().catch(() => {});
  }
});

// ── 启动 & 导出 OpenAPI YAML ─────────────────────────────────────────────────
async function start() {
  const port = Number(process.env.PORT) || 3000;
  // Default to localhost for stability; override with HOST=0.0.0.0 when needed.
  const host = process.env.HOST || '127.0.0.1';
  await app.listen({ port, host });

  // 导出 openapi.yaml 到项目根目录
  await app.ready();
  const spec = app.swagger({ yaml: true });
  const outPath = path.resolve(__dirname, '../openapi.yaml');
  fs.writeFileSync(outPath, spec, 'utf8');
  app.log.info(`OpenAPI spec exported to ${outPath}`);
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});

module.exports = app; // 方便测试
