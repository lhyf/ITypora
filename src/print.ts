import { invoke } from '@tauri-apps/api/core';

// Parse the static export without running document code or loading remote resources.
async function printDocument() {
  const html = await invoke<string>('print_data');
  const page = new DOMParser().parseFromString(html, 'text/html');
  for (const attr of page.documentElement.attributes) document.documentElement.setAttribute(attr.name, attr.value);
  document.title = page.title;
  document.head.append(...page.querySelectorAll('head style'));
  document.body.replaceWith(page.body);
  await Promise.all(Array.from(document.images, image => image.decode().catch(() => undefined)));
  await document.fonts.ready;
  document.body.getBoundingClientRect();
  await invoke('print_ready');
}
void printDocument();
