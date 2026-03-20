'use strict';

const path = require('path');
const fs = require('fs');
const DouyinDriver = require('./src/drivers/DouyinDriver');

const ACCOUNT   = 'my_account';
const VIDEO     = '/Users/nate/Movies/test.mp4';
const TITLE     = '主理人的 AI 自动化发布测试 #新能源 #solar #power generator';
const SHOTS_DIR = path.resolve(__dirname, 'screenshots');

// 确保截图目录存在
if (!fs.existsSync(SHOTS_DIR)) fs.mkdirSync(SHOTS_DIR);

// ── 带步骤编号的截图工具 ──────────────────────────────────────────────────────
let step = 0;
async function shot(page, label) {
  step++;
  const name = `${String(step).padStart(2, '0')}_${label.replace(/\s+/g, '_')}.png`;
  const file = path.join(SHOTS_DIR, name);
  await page.screenshot({ path: file, fullPage: false, animations: 'disabled', timeout: 10_000 })
    .catch(err => console.warn(`  ⚠️  Screenshot failed (${label}): ${err.message}`));
  console.log(`  📸 Screenshot saved: screenshots/${name}`);
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
(async () => {
  // 1. 验证视频文件存在
  if (!fs.existsSync(VIDEO)) {
    console.error(`❌  Video file not found: ${VIDEO}`);
    process.exit(1);
  }
  console.log(`✅  Video file found: ${VIDEO}`);

  const driver = new DouyinDriver();

  // 注入截图钩子：monkey-patch _dismissInfoPopupIfPresent 前后截图
  const origDismiss = driver._dismissInfoPopupIfPresent.bind(driver);
  driver._dismissInfoPopupIfPresent = async (page) => {
    await shot(page, 'before_popup_check');
    const dismissed = await origDismiss(page);
    if (dismissed) await shot(page, 'after_popup_dismissed');
    return dismissed;
  };

  console.log('\n── STEP 1  加载 session ───────────────────────────────────');
  await driver.loadState(ACCOUNT);
  const page = driver.page;
  await shot(page, 'session_loaded');

  console.log('\n── STEP 2  打开上传页面 ───────────────────────────────────');
  await page.goto('https://creator.douyin.com/creator-micro/content/upload', {
    waitUntil: 'domcontentloaded',
  });
  await shot(page, 'upload_page_opened');

  console.log('\n── STEP 3  选择视频文件 ───────────────────────────────────');
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 20_000 });
  await fileInput.setInputFiles(VIDEO);
  await shot(page, 'file_selected');
  console.log('  Video file handed to browser input.');

  console.log('\n── STEP 4  等待视频上传 / 转码完成 ───────────────────────');
  console.log('  (timeout: 120s — 视文件大小而定)');
  await page.waitForSelector(
    'input[placeholder*="标题"], textarea[placeholder*="标题"], div[class*="title"] input',
    { timeout: 120_000 }
  );
  await shot(page, 'upload_done_title_visible');
  console.log('  Upload complete.');

  console.log('\n── STEP 5  检测"完善作品信息"弹窗 ───────────────────────');
  await driver._dismissInfoPopupIfPresent(page);

  console.log('\n── STEP 6  填写标题 ───────────────────────────────────────');
  const titleInput = page.locator(
    'input[placeholder*="标题"], textarea[placeholder*="标题"], div[class*="title"] input'
  ).first();
  await titleInput.click({ clickCount: 3 });
  await titleInput.fill(TITLE);
  await shot(page, 'title_filled');
  console.log(`  Title: "${TITLE}"`);
  await driver.randomDelay();

  console.log('\n── STEP 7  发布前再次检测弹窗 ────────────────────────────');
  await driver._dismissInfoPopupIfPresent(page);

  console.log('\n── STEP 8  点击发布 ───────────────────────────────────────');
  const publishBtn = page.locator(
    'button:has-text("发布"), button:has-text("提交发布")'
  ).last();
  await publishBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await shot(page, 'before_publish_click');
  await publishBtn.click();
  console.log('  Publish button clicked.');

  console.log('\n── STEP 9  处理发布后弹窗 & 等待成功信号 ─────────────────');
  await driver._dismissInfoPopupIfPresent(page);

  await page.waitForFunction(
    () =>
      document.body.innerText.includes('发布成功') ||
      window.location.href.includes('manage'),
    undefined,
    { timeout: 30_000, polling: 1000 }
  ).catch(() => {
    console.warn('  ⚠️  Success signal not detected — check browser manually.');
  });

  await shot(page, 'final_result');

  console.log('\n✅  All steps completed. Closing browser in 5 seconds...');
  await new Promise(r => setTimeout(r, 5000));
  await driver.close();

  console.log(`\n── 截图目录：${SHOTS_DIR}`);
  fs.readdirSync(SHOTS_DIR)
    .filter(f => f.endsWith('.png'))
    .sort()
    .forEach(f => console.log(`   ${f}`));
})();
