const { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, screen, shell } = require('electron');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { atomicWrite, readDocument, listMarkdown, MAX_DOCUMENT_BYTES } = require('./files.cjs');
const { createSettingsStore } = require('./settings.cjs');
const { createMenu } = require('./menu.cjs');
const { commandLineFile, documentPath } = require('./open-requests.cjs');
const { latestRelease } = require('./updates.cjs');

if (!app.isPackaged && process.env.ITYPORA_TEST_USER_DATA) app.setPath('userData', path.resolve(process.env.ITYPORA_TEST_USER_DATA));
// A display-name change must not move existing settings/themes or custom profiles.
const preservedUserData = app.getPath('userData');
app.setName('ITypora');
app.setPath('userData', preservedUserData);
const initialFile = commandLineFile(process.argv, app.isPackaged);
// One process receives OS open requests. Each document owns an editor window.
if (!app.requestSingleInstanceLock({ file: initialFile })) { app.quit(); return; }

protocol.registerSchemesAsPrivileged([{ scheme: 'itypora-asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const editors = new Map();
let active;
let startupFiles = initialFile ? [initialFile] : [];
const entry = pathToFileURL(path.join(__dirname, '../dist/index.html')).href;
const dataFile = (name) => path.join(app.getPath('userData'), name);
const emptyState = () => ({ path: null, content: '', diskContent: '', dirty: false });
const isBlank = doc => !doc.state.path && !doc.state.dirty && !doc.state.content;
const fileKey = file => process.platform === 'win32' ? path.normalize(file).toLowerCase() : path.normalize(file);
// Compare real paths (e.g. /var and /private/var on macOS), but keep the
// selected path for saving, displaying the filename and resolving images.
async function documentKey(file) {
  return fileKey(await fs.realpath(file).catch(() => file));
}
function editorForFile(file, key) {
  return [...editors.values()].find(doc => doc.state.path &&
    (doc.key === key || fileKey(doc.state.path) === fileKey(file)));
}
function focusEditor(doc) {
  if (!doc || doc.window.isDestroyed()) return;
  const { window } = doc;
  if (window.isMinimized()) window.restore();
  window.show(); window.focus();
}
async function requestOpenFile(file) {
  if (!documentPath(file)) return;
  if (startupFiles) { startupFiles.push(file); return; }
  const key = await documentKey(file);
  const existing = editorForFile(file, key);
  if (existing) return focusEditor(existing);
  if (active?.ready && isBlank(active)) {
    // Let the renderer flush any keystrokes still in Vditor's input debounce.
    active.allowedFiles.add(file);
    active.window.webContents.send('open-file', file);
    focusEditor(active);
  } else createEditor({ file, key });
}
app.on('second-instance', (_event, argv, cwd, additionalData) => {
  const file = additionalData?.file || commandLineFile(argv, app.isPackaged, cwd);
  if (file) requestOpenFile(file);
  else focusEditor(active);
});
app.on('open-file', (event, file) => { event.preventDefault(); requestOpenFile(file); });

let recent = [];
let recentWrite = Promise.resolve();
let themes = [];
let checkingUpdates = false;
const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
const snapshot = ({ state }) => ({ path: state.path, content: state.content, dirty: state.dirty, recent });
function sendAction(name, window) {
  const doc = window ? editors.get(window.webContents) : active;
  if (!doc) return;
  if (name === 'check-updates') return checkForUpdates(doc.window);
  doc.window.webContents.send('action', name);
}
const rebuildMenu = () => Menu.setApplicationMenu(createMenu(sendAction, themes, recent, { ...active?.view, checkingUpdates }));
function broadcast(channel, value) {
  for (const { window } of editors.values()) window.webContents.send(channel, value);
}
let settingsStore;
const settingsSnapshot = () => settingsStore.snapshot();
function broadcastSettings() {
  const snapshot = settingsSnapshot();
  themes = snapshot.themes;
  rebuildMenu();
  broadcast('preferences-changed', snapshot);
  return snapshot;
}
async function importSettingsTheme(owner) {
  const result = await dialog.showOpenDialog(owner, { properties: ['openFile'], filters: [{ name: 'Typora CSS 主题', extensions: ['css'] }] });
  if (result.canceled) return null;
  const next = await settingsStore.add(result.filePaths[0]);
  await settingsStore.saveSettings({ theme: next.imported.id }); broadcastSettings();
  return next.imported;
}

async function checkForUpdates(owner) {
  if (checkingUpdates) return;
  checkingUpdates = true; rebuildMenu();
  try {
    const currentVersion = app.getVersion();
    const release = await latestRelease(currentVersion, (url, options) => net.fetch(url, options));
    if (owner.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(owner, {
      type: 'info', title: '检查更新',
      message: release?.newer ? `发现新版本 ITypora ${release.version}` : release ? '当前已是最新版本' : '暂时没有可用的正式版本',
      detail: `当前版本：${currentVersion}${release ? `\nGitHub 最新正式版：${release.version}` : ''}${release?.newer ? '\n\n打开 GitHub 发布页，下载安装包后即可升级。' : ''}`,
      buttons: release?.newer ? ['打开下载页面', '稍后再说'] : ['确定'],
      defaultId: 0, cancelId: release?.newer ? 1 : 0, noLink: true
    });
    if (release?.newer && response === 0) await shell.openExternal(release.url);
  } catch (error) {
    if (!owner.isDestroyed()) await dialog.showMessageBox(owner, {
      type: 'warning', title: '检查更新', message: '检查更新失败', detail: error.message,
      buttons: ['确定'], noLink: true
    }).catch(() => {});
  } finally {
    checkingUpdates = false;
    if (active) rebuildMenu();
  }
}

async function readJson(name, fallback) {
  try { return JSON.parse(await fs.readFile(dataFile(name), 'utf8')); } catch { return fallback; }
}
function sender(event) {
  if (event.senderFrame?.url === entry) return editors.get(event.sender);
}
function checkpoint(doc) {
  const text = doc.state.dirty ? JSON.stringify(doc.state) : '';
  if (text === doc.lastDraft) return doc.draftQueue;
  doc.lastDraft = text;
  doc.draftQueue = doc.draftQueue.then(async () => {
    if (text) await atomicWrite(dataFile(doc.draftName), text);
    else await fs.rm(dataFile(doc.draftName), { force: true });
  }).catch((error) => { doc.lastDraft = null; console.error('Draft checkpoint failed:', error.message); });
  return doc.draftQueue;
}
function remember(file) {
  recent = [file, ...recent.filter(item => fileKey(item) !== fileKey(file))].slice(0, 12);
  broadcast('recent-changed', recent);
  rebuildMenu();
  const text = JSON.stringify(recent);
  recentWrite = recentWrite.catch(() => {}).then(() => atomicWrite(dataFile('recent.json'), text));
  return recentWrite;
}
async function saveDocument(doc, saveAs = false) {
  const { window, state } = doc;
  let target = state.path;
  if (!target || saveAs) {
    const result = await dialog.showSaveDialog(window, {
      title: '保存 Markdown', defaultPath: target || '未命名.md',
      filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }]
    });
    if (result.canceled || !result.filePath) return null;
    target = result.filePath;
  }
  const other = editorForFile(target, await documentKey(target));
  if (other && other !== doc) throw new Error('该文件已在另一个窗口打开，请选择其他保存位置。');
  const content = state.content;
  if (target === state.path) {
    const disk = await fs.readFile(target, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (disk !== state.diskContent) {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', message: '磁盘上的文件已被其他程序修改或删除。',
        detail: '覆盖会替换外部修改。你也可以取消后另存为新文件。',
        buttons: ['取消', '覆盖保存'], defaultId: 0, cancelId: 0
      });
      if (response !== 1) return null;
    }
  }
  await atomicWrite(target, content);
  state.path = target;
  doc.key = await documentKey(target);
  state.diskContent = content;
  state.dirty = state.content !== content;
  await remember(target);
  await checkpoint(doc);
  return snapshot(doc);
}
async function canReplace(doc) {
  const { window, state } = doc;
  if (!state.dirty) return true;
  const { response } = await dialog.showMessageBox(window, {
    type: 'question', message: '要保存当前文档的修改吗？',
    buttons: ['保存', '不保存', '取消'], defaultId: 0, cancelId: 2
  });
  if (response === 2) return false;
  if (response === 0) return Boolean(await saveDocument(doc));
  return true;
}
async function openDocument(doc, file, reload = false) {
  const key = await documentKey(file);
  const existing = editorForFile(file, key);
  if (existing && !(reload && existing === doc)) { focusEditor(existing); return null; }
  if (existing && !await canReplace(doc)) return null;
  const content = await readDocument(file);
  // A second request can finish reading the same file while this one waits.
  const other = editorForFile(file, key);
  if (other && other !== doc) { focusEditor(other); return null; }
  const state = { path: file, content, diskContent: content, dirty: false };
  if (!existing && !isBlank(doc)) {
    createEditor({ state, key });
    await remember(file);
    return null;
  }
  doc.state = state;
  doc.key = key;
  await remember(file);
  await checkpoint(doc);
  return snapshot(doc);
}
// Typora on Chinese Windows resolves generic sans-serif (e.g. Mermaid text,
// CJK fallback of Latin-only stacks) to Microsoft YaHei; Chromium's own
// default here is the Japanese Meiryo, with different glyphs and line height.
function defaultFonts() {
  const locale = app.getLocale();
  const sansSerif = process.platform !== 'win32' || !/^zh/i.test(locale) ? undefined : /^zh-(TW|HK|MO|Hant)/i.test(locale) ? 'Microsoft JhengHei' : 'Microsoft YaHei';
  return sansSerif && { defaultFontFamily: { sansSerif } };
}
// A local image of the current document, addressed as
// itypora-asset://<window>/?/<path as written in the Markdown>: relative to the
// document (also above its folder, ../assets/a.png) or absolute (E:\a.png,
// file:///E:/a.png), as Typora shows them. The path rides in the query, where
// the browser does not resolve "..". Null when it is not an image or too large.
async function readAsset(doc, href) {
  if (!href.startsWith(doc.assetBase)) return null;
  const url = new URL(href);
  let value = url.search.slice(2);
  try { value = decodeURIComponent(value); } catch { /* A stray % is part of the name. */ }
  const file = /^file:/i.test(value), folder = doc.state.path && path.dirname(doc.state.path);
  if (!folder && !file && !path.isAbsolute(value)) return null;
  const target = await fs.realpath(file ? fileURLToPath(value) : folder ? path.resolve(folder, value) : path.resolve(value));
  const types = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif' };
  const type = types[path.extname(target).toLowerCase()];
  const stat = await fs.stat(target);
  if (!type || !stat.isFile() || stat.size > 20 * 1024 * 1024) return null;
  return { type, data: await fs.readFile(target) };
}
// Embeds the document's images in an exported page, so it needs no files beside
// it; one that cannot be read keeps its path, as written in the document.
async function embedAssets(doc, html) {
  const pattern = /(\ssrc=")(itypora-asset:\/\/[^/"]+\/[^"]*)"/g;
  const values = new Map();
  for (const [, , value] of html.matchAll(pattern)) {
    if (values.has(value)) continue;
    const href = value.replace(/&amp;/g, '&');
    const asset = await readAsset(doc, href).catch(() => null);
    values.set(value, asset ? `data:${asset.type};base64,${asset.data.toString('base64')}` : value.startsWith(doc.assetBase) ? value.slice(doc.assetBase.length) : value);
  }
  return html.replace(pattern, (_match, attribute, value) => `${attribute}${values.get(value)}"`);
}
async function chooseExport(doc, kind) {
  const { window, state } = doc;
  if (kind !== 'html' && kind !== 'pdf') throw new Error('Unknown export format');
  const name = state.path ? path.join(path.dirname(state.path), path.basename(state.path, path.extname(state.path))) : '未命名';
  const result = await dialog.showSaveDialog(window, {
    title: kind === 'pdf' ? '导出 PDF' : '导出 HTML', defaultPath: `${name}.${kind}`,
    filters: [kind === 'pdf' ? { name: 'PDF', extensions: ['pdf'] } : { name: 'HTML', extensions: ['html', 'htm'] }]
  });
  doc.exportTarget = result.canceled || !result.filePath ? null : { kind, file: result.filePath };
  return doc.exportTarget?.file || null;
}
// Prints the exported page in a hidden, offline window with scripts limited to
// this process, like the document window's own rendering.
async function printPdf(html) {
  const file = path.join(app.getPath('temp'), `itypora-export-${crypto.randomUUID()}.html`);
  await fs.writeFile(file, html, { encoding: 'utf8', mode: 0o600 });
  const printer = new BrowserWindow({
    show: false, width: 1000, height: 1400,
    webPreferences: { partition: `itypora-export-${crypto.randomUUID()}`, contextIsolation: true, nodeIntegration: false, sandbox: true, ...defaultFonts() }
  });
  try {
    const contents = printer.webContents;
    contents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(file|data):/i.test(details.url) || (details.url.startsWith('file:') && details.url !== pathToFileURL(file).href) }));
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    await printer.loadFile(file);
    await contents.executeJavaScript('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))))', true);
    return await contents.printToPDF({
      pageSize: 'A4', printBackground: true, preferCSSPageSize: true, generateDocumentOutline: true, generateTaggedPDF: true
    });
  } finally {
    printer.destroy();
    await fs.rm(file, { force: true });
  }
}
async function writeExport(doc, html) {
  const target = doc.exportTarget;
  doc.exportTarget = null;
  if (!target || typeof html !== 'string' || Buffer.byteLength(html) > MAX_EXPORT_BYTES) throw new Error('导出内容无效');
  html = await embedAssets(doc, html);
  await atomicWrite(target.file, target.kind === 'pdf' ? await printPdf(html) : html);
  return target.file;
}
function handle(channel, callback) {
  ipcMain.handle(channel, (event, ...args) => {
    const doc = sender(event);
    if (!doc) throw new Error('Untrusted IPC sender');
    const next = doc.operation.catch(() => {}).then(() => callback(doc, ...args));
    doc.operation = next;
    return next;
  });
}

// Leave the previous title bar visible when two windows would otherwise overlap.
function editorBounds() {
  if (!active) return { width: 1000, height: 800 };
  const bounds = active.window.getNormalBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
  const offset = (pos, min, max) => pos + 30 > max ? min : Math.max(min, pos + 30);
  return { width, height, x: offset(bounds.x, area.x, area.x + area.width - width), y: offset(bounds.y, area.y, area.y + area.height - height) };
}

function createEditor({ file, state = emptyState(), draftName, key } = {}) {
  // Keep recovery.json compatible with existing profiles. Other windows each
  // own a distinct file, even when several documents are still untitled.
  const primary = ![...editors.values()].some(doc => doc.draftName === 'recovery.json');
  const window = new BrowserWindow({
    ...editorBounds(), minWidth: 620, minHeight: 420,
    title: 'ITypora', backgroundColor: '#faf9f6', show: false,
    // Windows and Linux window and taskbar icon (macOS uses the app bundle's); npm run icon draws it.
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, ...defaultFonts() }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  const contents = window.webContents;
  const doc = {
    window, state, key, view: {}, allowedFiles: new Set(), operation: Promise.resolve(),
    draftName: draftName || (primary ? 'recovery.json' : `recovery-${crypto.randomUUID()}.json`),
    lastDraft: draftName ? JSON.stringify(state) : '', draftQueue: Promise.resolve(),
    assetBase: `itypora-asset://${crypto.randomUUID()}/?/`
  };
  // Reserve the path before starting the renderer, including during cold start.
  if (file) { doc.initialFile = file; state.path = file; }
  editors.set(contents, doc);
  active = doc;
  rebuildMenu();
  window.on('focus', () => { active = doc; rebuildMenu(); });
  window.on('close', event => {
    if (doc.closeAllowed) return;
    event.preventDefault();
    contents.send('action', 'close');
  });
  window.on('closed', () => {
    editors.delete(contents);
    if (active === doc) active = [...editors.values()].at(-1);
    if (active) rebuildMenu();
  });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(entry);
}

async function restoreDrafts() {
  const names = await fs.readdir(app.getPath('userData'));
  for (const name of names.filter(name => /^recovery(?:-[0-9a-f-]{36})?\.json$/.test(name))) {
    const recovery = await readJson(name, null);
    if (!recovery?.dirty || typeof recovery.content !== 'string') continue;
    const file = typeof recovery.path === 'string' ? recovery.path : null;
    const { response } = await dialog.showMessageBox({
      message: '发现上次未保存的文档', detail: file || recovery.content.slice(0, 120),
      buttons: ['恢复草稿', '丢弃草稿'], defaultId: 0, cancelId: 0
    });
    if (response === 0) createEditor({ state: { ...recovery, path: file }, draftName: name, key: file && await documentKey(file) });
    else await fs.rm(dataFile(name), { force: true });
  }
}

app.whenReady().then(async () => {
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  recent = await readJson('recent.json', []);
  if (!Array.isArray(recent)) recent = [];
  recent = recent.filter((value) => typeof value === 'string').slice(0, 12);
  settingsStore = createSettingsStore(app.getPath('userData'), path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources'), 'themes'));
  themes = (await settingsStore.initialize()).themes;
  protocol.handle('itypora-asset', async (request) => {
    try {
      const doc = [...editors.values()].find(doc => request.url.startsWith(doc.assetBase));
      if (!doc) return new Response('', { status: 403 });
      const asset = await readAsset(doc, request.url);
      if (!asset) return new Response('', { status: 403 });
      return new Response(asset.data, { headers: { 'Content-Type': asset.type, 'Cache-Control': 'no-store' } });
    } catch { return new Response('', { status: 404 }); }
  });
  ipcMain.on('renderer-ready', event => {
    const doc = sender(event);
    if (doc) doc.ready = true;
  });
  ipcMain.on('view-update', (event, update) => {
    const doc = sender(event);
    if (!doc || !update || typeof update !== 'object') return;
    const next = {};
    for (const key of ['sidebar', 'source', 'focus', 'typewriter', 'statusbar', 'editing', 'inTable', 'inCode', 'inTask', 'inList']) next[key] = Boolean(update[key]);
    next.theme = typeof update.theme === 'string' ? update.theme.slice(0, 100) : 'paper';
    if (JSON.stringify(next) !== JSON.stringify(doc.view)) {
      doc.view = next;
      if (active === doc) rebuildMenu();
    }
  });
  handle('initialize', async doc => {
    let openError;
    const file = doc.initialFile;
    if (file) {
      doc.initialFile = null;
      try { await openDocument(doc, file, true); }
      catch (error) { doc.state = emptyState(); openError = `无法打开 ${path.basename(file)}：${error.message}`; }
    }
    return { ...snapshot(doc), ...settingsSnapshot(), assetBase: doc.assetBase, platform: process.platform, openError };
  });
  handle('open', async (doc, file) => {
    if (file && (typeof file !== 'string' || !(doc.allowedFiles.has(file) || recent.includes(file)))) throw new Error('请通过文件选择器打开文档。');
    if (file) return openDocument(doc, file);
    const result = await dialog.showOpenDialog(doc.window, { properties: ['openFile'], filters: [{ name: 'Markdown / 文本', extensions: ['md', 'markdown', 'mdown', 'txt'] }] });
    if (result.canceled) return null;
    return openDocument(doc, result.filePaths[0], true);
  });
  handle('open-dropped', async (doc, file) => {
    if (!documentPath(file)) throw new Error('请拖入本地 Markdown 或文本文件（.md、.markdown、.mdown、.txt）。');
    return openDocument(doc, file);
  });
  handle('folder', async doc => {
    const result = await dialog.showOpenDialog(doc.window, { properties: ['openDirectory'] });
    if (result.canceled) return null;
    const files = await listMarkdown(result.filePaths[0]);
    files.forEach((file) => doc.allowedFiles.add(file.path));
    return { root: result.filePaths[0], files };
  });
  handle('new-document', () => createEditor());
  handle('save', saveDocument);
  handle('export-target', chooseExport);
  handle('export-write', writeExport);
  handle('close', async doc => {
    if (!await canReplace(doc)) return;
    doc.state.dirty = false;
    await checkpoint(doc);
    doc.closeAllowed = true;
    doc.window.close();
  });
  handle('open-preferences', (doc, section) => doc.window.webContents.send('preferences-section', typeof section === 'string' ? section : 'general'));
  const preferencesCommands = {
    get: () => settingsSnapshot(),
    save: async (doc, update) => { await settingsStore.saveSettings(update); return broadcastSettings(); },
    import: async doc => { await importSettingsTheme(doc.window); return settingsSnapshot(); },
    refresh: async () => { await settingsStore.refresh(); return broadcastSettings(); },
    folder: async () => { const error = await shell.openPath(settingsStore.folder); if (error) throw new Error(error); },
    gallery: () => shell.openExternal('https://theme.typora.io/'),
    'read-css': () => settingsStore.customCss(),
    'save-css': async (doc, css) => { await settingsStore.customCss(css); return broadcastSettings(); }
  };
  // Preference writes are shared, but document operations and dialogs are local.
  let settingsQueue = Promise.resolve();
  function settingsOperation(callback) {
    settingsQueue = settingsQueue.catch(() => {}).then(callback);
    return settingsQueue;
  }
  handle('import-theme', doc => settingsOperation(() => importSettingsTheme(doc.window)));
  handle('save-preferences', (doc, update) => settingsOperation(() => preferencesCommands.save(doc, update)));
  handle('preferences-command', (doc, command, value) => {
    if (!Object.hasOwn(preferencesCommands, command)) throw new Error('Untrusted settings request');
    return settingsOperation(() => preferencesCommands[command](doc, value));
  });
  ipcMain.on('document-update', (event, update) => {
    const doc = sender(event);
    if (!doc || typeof update?.content !== 'string' || Buffer.byteLength(update.content) > MAX_DOCUMENT_BYTES * 2) return;
    doc.state.content = update.content;
    doc.state.dirty = Boolean(update.dirty);
    doc.window.setDocumentEdited(doc.state.dirty);
  });
  await restoreDrafts();
  const files = startupFiles;
  startupFiles = null;
  for (const file of files) await requestOpenFile(file);
  if (!editors.size) createEditor();
  setInterval(() => { for (const doc of editors.values()) checkpoint(doc); }, 1000).unref();
});
app.on('window-all-closed', () => app.quit());
