const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { compileTheme } = require('../src/theme-compiler.mjs');
const { isWithin } = require('./files.cjs');

const mime = {
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp'
};

async function importTheme(file) {
  const root = await fs.realpath(path.dirname(file));
  let totalBytes = 0;
  const cache = new Map();
  async function local(reference, from) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/|\\)/i.test(reference)) throw new Error('仅支持主题文件夹内的相对资源路径');
    const target = await fs.realpath(path.resolve(path.dirname(from), decodeURIComponent(reference.split(/[?#]/)[0])));
    if (!isWithin(root, target)) throw new Error('主题资源不能超出所选 CSS 所在的文件夹');
    return target;
  }
  async function read(target) {
    if (cache.has(target)) return cache.get(target);
    const stat = await fs.stat(target);
    if (stat.size > 16 * 1024 * 1024 || totalBytes + stat.size > 20 * 1024 * 1024) throw new Error('主题资源超过大小限制（单文件 16 MB，总计 20 MB）');
    totalBytes += stat.size;
    const bytes = await fs.readFile(target);
    cache.set(target, bytes);
    return bytes;
  }
  const result = await compileTheme(await fs.realpath(file), {
    load: async target => (await read(target)).toString('utf8'),
    resolve: local,
    async embed(reference, target) {
      const asset = await local(reference, target);
      const type = mime[path.extname(asset).toLowerCase()];
      if (!type) throw new Error('不支持的主题资源：' + path.basename(asset));
      return 'data:' + type + ';base64,' + (await read(asset)).toString('base64');
    }
  });
  return { ...result, id: crypto.randomUUID(), name: path.basename(file, '.css'), importedAt: new Date().toISOString() };
}
module.exports = { importTheme };
