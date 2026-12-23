import { _electron as electron, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { menuIn } from './editor-windows.mjs';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'itypora-navigation-'));
const file = path.join(temporary, '导航.md');
const paragraphs = '正文段落。\n\n'.repeat(34);
const original = [
  '# 导航', '[第一章](#first) · [第二章](#second) · [中文](#%E6%97%A7%E5%BC%8F) · [标题](#target)',
  '```html\n<a id="first"></a>\n```', paragraphs,
  '<a id="first"></a>\n## 开篇说明', paragraphs,
  "<a id='second'></a>\n<a id='another'></a>\n## 示例说明", paragraphs,
  '<a name="旧式"></a>\n## 旧式说明', paragraphs,
  '## target', paragraphs
].join('\n\n');
await fs.writeFile(file, original);
const app = await electron.launch({ args: ['.', file], env: { ...process.env, ITYPORA_TEST_USER_DATA: path.join(temporary, 'profile') } });
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (const mode of ['ir', 'wysiwyg']) {
    if (mode === 'wysiwyg') await page.evaluate(() => window.desktop.savePreferences({ mode: 'wysiwyg' }));
    await expect(page.locator(`.vditor-${mode} #write h1`)).toBeVisible({ timeout: 30000 });
    const url = page.url();
    for (const [label, text] of [['第一章', '开篇说明'], ['第二章', '示例说明'], ['中文', '旧式说明'], ['标题', 'target']]) {
      const link = page.locator('#write .vditor-ir__link, #write a').filter({ hasText: label });
      await link.click({ modifiers: ['ControlOrMeta'] });
      await expect(page.locator('#write h2').filter({ hasText: text })).toBeInViewport();
      expect(page.url()).toBe(url);
    }
    await expect(page.locator('#dirty-dot')).toBeHidden();
    await menuIn(app, page, 'save');
    expect(await fs.readFile(file, 'utf8')).toBe(original);
    console.log(`PASS ${mode}: explicit HTML anchors, adjacent anchors, encoded names and headings, no changes to Markdown`);
  }
  expect(errors).toEqual([]);
} finally {
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
  await app.close();
  await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5 });
}
