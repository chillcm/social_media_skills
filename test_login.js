'use strict';

const DouyinDriver = require('./src/drivers/DouyinDriver');

(async () => {
  const driver = new DouyinDriver();
  console.log('Launching browser — please scan the QR code to log in...');
  await driver.login('my_account');
  console.log('Done. Browser will remain open for 3 seconds then close.');
  await new Promise(r => setTimeout(r, 3000));
  await driver.close();
})();
