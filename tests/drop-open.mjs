import { _electron as electron, expect } from '@playwright/test';
import { sourceEditor } from './source-editor.mjs';
import { menuIn, openedWindow } from './editor-windows.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'itypora-drop-'));
const data = path.join(temporary, 'profile');
const first = path.join(temporary, '中文 拖入 #% 文档.MD');
const second = path.join(temporary, '第二份.markdown');
const third = path.join(temporary, '第三份.mdown');
const text = path.join(temporary, '纯文本.txt');
const original = '\uFEFF# 拖入文档\r\n\r\n原始 **内容**。\r\n\r\n![本地图片](pixel.png)\r\n';
await fs.mkdir(data);
await fs.writeFile(first, original);
await fs.writeFile(second, '# 第二份\n\n第二份正文\n');
await fs.writeFile(third, '# 第三份\n\n第三份正文\n');
await fs.writeFile(text, '纯文本正文\n');
await fs.writeFile(path.join(temporary, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aElQAAAAASUVORK5CYII=', 'base64'));
await fs.mkdir('test-results', { recursive: true });
const executablePath = process.argv[2];
const app = await electron.launch(executablePath
  ? { executablePath: path.resolve(executablePath), args: [`--user-data-dir=${data}`] }
  : { args: ['.'], env: { ...process.env, ITYPORA_TEST_USER_DATA: data } });
const errors = [];
try {
  const page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  await expect(page.locator('#write')).toBeVisible({ timeout: 30000 });
  const session = await page.context().newCDPSession(page);
  // CDP supplies disk-backed native Files, exercising webUtils and the real IPC.
  const drop = async (files, target = '#write') => {
    const box = await page.locator(target).boundingBox();
    if (!box) throw new Error(`Hidden drop target: ${target}`);
    const x = box.x + Math.min(box.width / 2, 80);
    const y = box.y + Math.min(box.height / 2, 40);
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await session.send('Input.dispatchDragEvent', { type, x, y, data });
    }
  };
  const menu = command => menuIn(app, page, command);
  await app.evaluate(({ dialog }) => {
    globalThis.dropPrompts = 0;
    dialog.showMessageBox = async () => { globalThis.dropPrompts++; return { response: 2 }; };
    dialog.showOpenDialog = async () => { throw new Error('A drop must not show the file picker'); };
  });
  const replaced = async file => {
    await expect(page.locator('#document-name')).toHaveText(path.basename(file));
    await expect(page.locator('#dirty-dot')).toBeHidden();
  };
  // The regular open channel must continue to reject arbitrary renderer paths.
  const restricted = await page.evaluate(async file => {
    try { await window.desktop.open(file); return false; } catch { return true; }
  }, first);
  expect(restricted).toBe(true);
  await drop([first]);
  await replaced(first);
  await expect(page.locator('#write')).toContainText('拖入文档');
  await expect.poll(() => page.locator('#write img').first().evaluate(image => image.naturalWidth)).toBe(1);
  await expect.poll(async () => JSON.parse(await fs.readFile(path.join(data, 'recent.json'), 'utf8'))[0]).toBe(first);
  await menu('save');
  expect(await fs.readFile(first, 'utf8')).toBe(original);
  console.log('PASS: native drop opens a Chinese path with spaces, # and %, resolves local images, remembers it and preserves BOM/CRLF');

  // File navigation is prevented and unsupported/multiple files leave text alone.
  const entry = page.url();
  await drop([path.join(temporary, 'pixel.png')]);
  await expect(page.locator('#toast')).toContainText('请拖入 Markdown 或文本文件');
  await replaced(first);
  expect(page.url()).toBe(entry);
  await drop([first, second]);
  await expect(page.locator('#toast')).toContainText('请一次拖入一个');
  await replaced(first);
  const forged = await page.evaluate(async () => {
    try { await window.desktop.openDropped(new File(['# 假文件'], 'fake.md')); return false; } catch { return true; }
  });
  expect(forged).toBe(true);
  await replaced(first);
  // A text-only drag still reaches the editor rather than the document opener.
  expect(await page.evaluate(() => {
    const transfer = new DataTransfer(); transfer.setData('text/plain', '正文');
    const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer });
    document.querySelector('.statusbar').dispatchEvent(event);
    return event.defaultPrevented;
  })).toBe(false);
  console.log('PASS: invalid/multiple drops and forged Files are rejected; text drags and the restricted open channel are preserved');

  // Typing then immediately dropping must flush Vditor's debounced input.
  await page.locator('#write p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('拖入前即时输入');
  const secondPage = await openedWindow(app, second, () => drop([second]));
  await expect(page.locator('#dirty-dot')).toBeVisible();
  await expect(page.locator('#write')).toContainText('拖入前即时输入');
  expect(await fs.readFile(first, 'utf8')).toBe(original);
  expect(await app.evaluate(() => globalThis.dropPrompts)).toBe(0);
  await menu('save');
  expect(await fs.readFile(first, 'utf8')).toContain('拖入前即时输入');
  await menuIn(app, secondPage, 'close');
  console.log('PASS: a drop preserves immediate rich-editor input without saving or replacing it');

  await menu('source');
  await sourceEditor(page).fill('# 未保存修改\n\n需要保留');
  const thirdPage = await openedWindow(app, third, () => drop([third], '#source-editor .CodeMirror'));
  await sourceEditor(page).toHaveValue('# 未保存修改\n\n需要保留');
  await expect(page.locator('#document-name')).toHaveText(path.basename(first));
  await expect(page.locator('#dirty-dot')).toBeVisible();
  await expect(thirdPage.locator('#write h1')).toContainText('第三份');
  await menuIn(app, thirdPage, 'close');
  await drop([first], '#source-editor .CodeMirror');
  await sourceEditor(page).toHaveValue('# 未保存修改\n\n需要保留');
  await expect(page.locator('#dirty-dot')).toBeVisible();
  expect(await app.evaluate(() => globalThis.dropPrompts)).toBe(0);
  expect(app.windows()).toHaveLength(1);
  console.log('PASS: source-mode drops preserve the draft and dropping the same file keeps one editor');

  await menu('save');
  await page.evaluate(() => window.desktop.savePreferences({ mode: 'wysiwyg' }));
  await menu('source');
  await expect(page.locator('.vditor-wysiwyg #write')).toBeVisible();
  await menu('sidebar');
  const textPage = await openedWindow(app, text, () => drop([text], '.sidebar'));
  await expect(textPage.locator('.vditor-wysiwyg #write')).toContainText('纯文本正文');
  await menuIn(app, textPage, 'close');
  await menu('appearance');
  await expect(page.locator('#preferences')).toBeVisible();
  const next = await openedWindow(app, second, () => drop([second], '#preferences'));
  await expect(page.locator('#preferences')).toBeHidden();
  await menuIn(app, next, 'close');
  await replaced(first);
  console.log('PASS: WYSIWYG mode, sidebar and preferences drops open separate editors');

  const invalid = path.join(temporary, 'UTF16.md');
  const oversized = path.join(temporary, 'oversized.md');
  await fs.writeFile(invalid, Buffer.from([0xff, 0xfe, 65, 0]));
  await fs.writeFile(oversized, Buffer.alloc(10 * 1024 * 1024 + 1, 65));
  await drop([invalid]);
  await expect(page.locator('#toast')).toContainText('二进制或 UTF-16');
  await replaced(first);
  await drop([oversized]);
  await expect(page.locator('#toast')).toContainText('10 MB');
  await replaced(first);
  const retry = await openedWindow(app, third, () => drop([third], '.statusbar'));
  await expect(retry.locator('#write h1')).toContainText('第三份');
  await menuIn(app, retry, 'close');
  expect(page.url()).toBe(entry);
  expect(errors).toEqual([]);
  await page.screenshot({ path: 'test-results/drop-open.png' });
  console.log('PASS: file validation errors preserve the current document and later drops still work; no renderer errors');
} finally {
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
  await app.close();
  const root = await fs.realpath(os.tmpdir());
  const real = await fs.realpath(temporary);
  if (path.relative(root, real).startsWith('..')) throw new Error('Unsafe test cleanup path');
  await fs.rm(real, { recursive: true, force: true });
}
