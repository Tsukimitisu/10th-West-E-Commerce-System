import { chromium } from '@playwright/test';

const browser = await chromium.launch({
  headless: false,
  executablePath: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'
});

const context = await browser.newContext({
  viewport: { width: 1440, height: 900 }
});

const page = await context.newPage();

page.on('console', msg => {
  console.log('[BROWSER]', msg.type(), msg.text());
});

page.on('pageerror', error => {
  console.log('[PAGE ERROR]', error.message);
});

page.on('requestfailed', request => {
  console.log('[FAILED REQUEST]', request.method(), request.url());
});

await page.goto('https://10thwestmotoparts.com', {
  waitUntil: 'domcontentloaded'
});

console.log('');
console.log('Brave is now controlled by Playwright.');
console.log('Press ENTER here in PowerShell to close it.');

await new Promise(resolve => {
  process.stdin.once('data', resolve);
});

await browser.close();
