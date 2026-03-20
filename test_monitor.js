'use strict';

const DouyinDriver = require('./src/drivers/DouyinDriver');

const ACCOUNT = 'my_account';

// ── 终端表格打印 ──────────────────────────────────────────────────────────────
function printTable(rows) {
  if (!rows.length) {
    console.log('  (no rows to display)');
    return;
  }
  const cols = Object.keys(rows[0]);
  // 计算每列最大宽度（中文字符按 2 计）
  const charWidth = (s) => [...String(s)].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  const widths = cols.map((col) =>
    Math.max(charWidth(col), ...rows.map((r) => charWidth(r[col] ?? '')))
  );
  const pad = (s, w) => {
    s = String(s ?? '');
    const cw = charWidth(s);
    return s + ' '.repeat(Math.max(0, w - cw));
  };
  const sep = '+-' + widths.map((w) => '-'.repeat(w)).join('-+-') + '-+';
  const row2str = (r) =>
    '| ' + cols.map((c, i) => pad(r[c] ?? '', widths[i])).join(' | ') + ' |';

  console.log(sep);
  console.log(row2str(Object.fromEntries(cols.map((c) => [c, c]))));
  console.log(sep);
  rows.forEach((r) => console.log(row2str(r)));
  console.log(sep);
}

// ── 诊断：DOM 快照（仅在无结果时触发）──────────────────────────────────────
async function diagnose(driver) {
  const page = driver.page;
  if (!page) return;

  console.log('\n── DOM 诊断（无消息时触发）──────────────────────────────────');
  console.log('当前 URL:', page.url());

  const info = await page.evaluate(() => {
    // 列出所有含关键词的 class，帮助定位真实选择器
    const keywords = ['session', 'conversation', 'message', 'contact', 'chat', 'inbox'];
    const classSet = new Set();
    document.querySelectorAll('*').forEach((el) => {
      el.classList.forEach((cls) => {
        if (keywords.some((kw) => cls.toLowerCase().includes(kw))) {
          classSet.add(cls);
        }
      });
    });
    return {
      title: document.title,
      matchedClasses: [...classSet].slice(0, 40), // 最多打印 40 个
      bodyText: document.body.innerText.slice(0, 300),
    };
  });

  console.log('页面标题:', info.title);
  console.log('body 前 300 字符:\n ', info.bodyText.replace(/\n+/g, ' '));
  console.log('\n匹配到的 class 列表（用于修正选择器）:');
  info.matchedClasses.forEach((c) => console.log('  .' + c));
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
(async () => {
  console.log(`\n═══ Douyin Message Monitor — account: ${ACCOUNT} ═══\n`);
  const driver = new DouyinDriver();

  let messages = [];
  try {
    messages = await driver.getMessages(ACCOUNT);
  } catch (err) {
    console.error('❌  getMessages threw:', err.message);
    // 如果 driver 还活着，做 DOM 诊断
    await diagnose(driver).catch(() => {});
    await driver.close().catch(() => {});
    process.exit(1);
  }

  console.log(`\n── 结果：共 ${messages.length} 条会话 ─────────────────────────\n`);

  if (!messages.length) {
    console.log('未抓到数据，重新打开页面做 DOM 诊断...');
    await driver.loadState(ACCOUNT);
    const page = driver.page;

    // 先到主页，通过点击导航来找到私信的真实 URL
    await page.goto('https://creator.douyin.com/creator-micro/home', {
      waitUntil: 'load', timeout: 30_000,
    });
    await new Promise(r => setTimeout(r, 2000));

    console.log('\n── 点击侧边栏「私信管理」，捕获真实 URL ──────────────────');
    // 侧边栏已展开，直接点「私信管理」
    const dmItem = page.locator('text=私信管理').first();
    if (await dmItem.count()) {
      await dmItem.click();
      await new Promise(r => setTimeout(r, 3000));
      console.log('私信管理页 URL:', page.url());
    } else {
      // 先展开互动管理再点
      const intItem = page.locator('text=互动管理').first();
      if (await intItem.count()) {
        await intItem.click();
        await new Promise(r => setTimeout(r, 1500));
        await page.locator('text=私信管理').first().click().catch(() => {});
        await new Promise(r => setTimeout(r, 3000));
        console.log('（展开后）私信管理页 URL:', page.url());
      }
    }

    await diagnose(driver);
    await driver.close().catch(() => {});
    process.exit(0);
  }

  const unread = messages.filter((m) => m.unread && m.unread !== '-' && m.unread !== '0');

  console.log(`共 ${messages.length} 条会话，其中未读 ${unread.length} 条\n`);

  if (!unread.length) {
    console.log('无未读消息。');
  } else {
    const display = unread.map((m) => ({
      发送者:   m.sender,
      未读条数: m.unread,
      消息内容: m.content.length > 40 ? m.content.slice(0, 38) + '…' : m.content,
    }));
    printTable(display);
  }
})();
