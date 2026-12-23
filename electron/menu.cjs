// Electron 0.4.7 comparison harness. The release menu is built by Tauri.
const { Menu } = require('electron');
const { menuTemplate } = require('../src/menu.mjs');

function createMenu(action, themes, recent, view = {}) {
  const wire = item => item.submenu ? { ...item, submenu: item.submenu.map(wire) }
    : item.id ? { ...item, click: (_item, window) => action(item.id, window) } : item;
  return Menu.buildFromTemplate(menuTemplate(themes, recent, view, process.platform === 'darwin').map(wire));
}
module.exports = { createMenu };
