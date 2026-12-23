import { expect } from '@playwright/test';
import path from 'node:path';

export async function windowId(app, page) {
  const handle = await app.browserWindow(page);
  try { return await handle.evaluate(window => window.id); }
  finally { await handle.dispose(); }
}

export async function menuIn(app, page, command) {
  const id = await windowId(app, page);
  await app.evaluate(({ Menu, BrowserWindow }, { id, command }) => new Promise(resolve => {
    const window = BrowserWindow.fromId(id);
    const item = Menu.getApplicationMenu().getMenuItemById(command);
    if (command === 'close') window.once('closed', () => resolve());
    else window.webContents.ipc.once('action-complete', () => resolve());
    item.click(item, window);
  }), { id, command });
}

export async function openedWindow(app, file, open) {
  const [page] = await Promise.all([app.waitForEvent('window', { timeout: 20000 }), open()]);
  await expect(page.locator('#document-name')).toHaveText(file ? path.basename(file) : '未命名', { timeout: 30000 });
  await expect(page.locator('#write')).toBeVisible();
  return page;
}
