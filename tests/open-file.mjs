import { _electron as electron, expect } from '@playwright/test';
import { menuIn, openedWindow, windowId } from './editor-windows.mjs';
import electronPath from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { sourceEditor } from './source-editor.mjs';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'itypora-open-file-'));
const profile = path.join(temporary, 'profile');
const folder = path.join(temporary, 'docs');
const alias = path.join(temporary, 'alias');
await fs.mkdir(folder);
await fs.symlink(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
const file = path.join(folder, '中文 冷启动 #% 文档.md');
const second = path.join(temporary, 'sub', '运行中再次打开.markdown');
const third = path.join(temporary, '排队打开.mdown');
const original = '# 默认编辑器冷启动\r\n\r\n正文与 **粗体**。\r\n\r\n![本地图片](pixel.png)\r\n';
await fs.writeFile(file, original);
await fs.mkdir(path.dirname(second));
await fs.copyFile('examples/markdown-test-assets/sample.png', path.join(path.dirname(second), 'pixel.png'));
await fs.writeFile(second, '# 第二个文档\n\n运行中打开\n\n![本地图片](pixel.png)\n');
await fs.writeFile(third, '# 排队文档\n');
await fs.writeFile(path.join(folder, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aElQAAAAASUVORK5CYII=', 'base64'));
await fs.mkdir('test-results', { recursive: true });
const executablePath = process.argv[2] && path.resolve(process.argv[2]);
const project = path.resolve('.');
const env = { ...process.env, ITYPORA_TEST_USER_DATA: profile };
const args = target => executablePath ? [`--user-data-dir=${profile}`, target] : [project, target];
let app;
const errors = [];
const launch = async target => {
  app = await electron.launch({ ...(executablePath ? { executablePath } : {}), args: args(target), cwd: temporary, env });
  app.on('window', page => page.on('pageerror', error => errors.push(error.message)));
  const page = await app.firstWindow();
  await expect(page.locator('#write')).toBeVisible({ timeout: 30000 });
  return page;
};
const openAgain = target => new Promise((resolve, reject) => {
  // Match Playwright's launch defaults, including Linux CI's sandbox setup.
  const child = spawn(executablePath || electronPath, ['--no-sandbox', ...args(target)], { cwd: temporary, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { diagnostics = (diagnostics + text).slice(-8000); });
  const timer = setTimeout(() => { child.kill(); reject(new Error(`Second instance did not exit: ${diagnostics}`)); }, 45000);
  child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', (code, signal) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Second instance exited with ${signal || code}\n${diagnostics}`)); });
});
try {
  let page = await launch(path.relative(temporary, file));
  await expect(page.locator('#document-name')).toHaveText(path.basename(file));
  await expect(page.locator('#write h1')).toContainText('默认编辑器冷启动');
  await expect.poll(() => page.locator('#write img').evaluate(image => image.naturalWidth)).toBe(1);
  await expect(page.locator('.sidebar')).toBeHidden();
  await menuIn(app, page, 'save');
  expect(await fs.readFile(file, 'utf8')).toBe(original);
  console.log('PASS: a fresh cold launch opens the OS document argument, including Unicode/spaces/#/%, relative images and CRLF');

  await app.evaluate(({ dialog }) => { globalThis.openPrompts = 0; dialog.showMessageBox = async () => { globalThis.openPrompts++; return { response: 2 }; }; });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
  const other = await openedWindow(app, second, () => openAgain(second));
  await expect(other.locator('#write h1')).toContainText('第二个文档');
  await expect(page.locator('#document-name')).toHaveText(path.basename(file));
  await expect.poll(() => other.locator('#write img').evaluate(image => image.naturalWidth)).toBeGreaterThan(1);
  await page.locator('#write img').evaluate(async image => {
    const probe = new Image(); probe.src = image.src; await probe.decode();
    if (probe.naturalWidth !== 1) throw new Error('Wrong image base');
  });
  await expect.poll(() => page.locator('#write img').evaluate(image => image.naturalWidth)).toBe(1);
  expect(app.windows()).toHaveLength(2);
  console.log('PASS: a real second process opens a separate editor with its own document-relative image base');

  await menuIn(app, other, 'source');
  await sourceEditor(other).fill('# 未保存内容');
  // macOS can report the same file via /var and /private/var. Exercise a
  // directory alias explicitly on every platform.
  await openAgain(path.join(alias, path.basename(file)));
  const firstId = await windowId(app, page);
  await expect.poll(() => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isMinimized(), firstId)).toBe(false);
  await expect(page.locator('#write h1')).toContainText('默认编辑器冷启动');
  await sourceEditor(other).toHaveValue('# 未保存内容');
  expect(app.windows()).toHaveLength(2);
  expect(await app.evaluate(() => globalThis.openPrompts)).toBe(0);
  console.log('PASS: reopening an existing file restores its window without replacing another draft');

  await menuIn(app, page, 'source');
  await sourceEditor(page).fill('# 窗口一草稿');
  const drafts = async () => {
    const names = (await fs.readdir(profile)).filter(name => /^recovery.*\.json$/.test(name));
    return (await Promise.all(names.map(async name => JSON.parse(await fs.readFile(path.join(profile, name), 'utf8')).content))).sort();
  };
  await expect.poll(drafts).toEqual(['# 未保存内容', '# 窗口一草稿']);
  await menuIn(app, other, 'save');
  expect(await fs.readFile(second, 'utf8')).toBe('# 未保存内容');
  expect(await fs.readFile(file, 'utf8')).toBe(original);
  await expect.poll(drafts).toEqual(['# 窗口一草稿']);
  await expect(page.locator('#dirty-dot')).toBeVisible();
  await expect(other.locator('#dirty-dot')).toBeHidden();
  console.log('PASS: each window checkpoints its own draft and Save targets only the requested editor');

  // A pending close prompt must not block a file open from Finder.
  await app.evaluate(({ dialog, BrowserWindow }, id) => {
    dialog.showMessageBox = () => new Promise(resolve => { globalThis.cancelClose = () => resolve({ response: 2 }); });
    BrowserWindow.fromId(id).close();
  }, firstId);
  await expect.poll(() => app.evaluate(() => !!globalThis.cancelClose)).toBe(true);
  const finder = target => app.evaluate(({ app }, file) => app.emit('open-file', { preventDefault() {} }, file), target);
  const last = await openedWindow(app, third, () => finder(third));
  await expect(last.locator('#write h1')).toContainText('排队文档');
  await app.evaluate(({ dialog }) => { globalThis.cancelClose(); dialog.showMessageBox = async () => ({ response: 1 }); });
  await sourceEditor(page).toHaveValue('# 窗口一草稿');
  await menuIn(app, last, 'close');
  await expect.poll(() => app.windows().length).toBe(2);
  await menuIn(app, page, 'close');
  await expect.poll(() => app.windows().length).toBe(1);
  await expect.poll(drafts).toEqual([]);
  expect(await fs.readFile(file, 'utf8')).toBe(original);
  console.log('PASS: independent close prompts, Finder open and draft cleanup leave the other editor running');

  await app.evaluate(({ dialog }, target) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] }); }, third);
  const picked = await openedWindow(app, third, () => menuIn(app, other, 'open'));
  await expect(other.locator('#document-name')).toHaveText(path.basename(second));
  await menuIn(app, picked, 'close');
  const reopened = await openedWindow(app, third, () => menuIn(app, other, 'recent:0'));
  await menuIn(app, reopened, 'close');
  await menuIn(app, other, 'source');
  await menuIn(app, other, 'sidebar');
  console.log('PASS: Open and Recent open new windows and preserve the source window');
  await app.close(); app = null;
  page = await launch(second);
  await expect(page.locator('#document-name')).toHaveText(path.basename(second));
  await expect(page.locator('#write h1')).toContainText('未保存内容');
  await expect(page.locator('.sidebar')).toBeVisible();
  console.log('PASS: reopening after a complete exit opens the selected document and preserves the existing sidebar preference');
  await app.close(); app = null;
  page = await launch(path.join(temporary, '不存在.md'));
  await expect(page.locator('#toast')).toContainText('无法打开 不存在.md');
  await openAgain(file);
  await expect(page.locator('#document-name')).toHaveText(path.basename(file));
  await expect(page.locator('#write h1')).toContainText('默认编辑器冷启动');
  expect(errors).toEqual([]);
  await expect(page.locator('#toast')).toBeHidden({ timeout: 10000 });
  await page.screenshot({ path: 'test-results/open-file.png' });
  console.log('PASS: missing startup files report an error without blocking later opens; no renderer errors');
} finally {
  if (app) {
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); }).catch(() => {});
    await app.close();
  }
  const relative = path.relative(await fs.realpath(os.tmpdir()), await fs.realpath(temporary));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Unsafe cleanup');
  await fs.rm(temporary, { recursive: true, force: true });
}
