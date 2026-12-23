import { invoke } from '@tauri-apps/api/core';

// Parse the static export without running document code or loading remote resources.
async function printDocument() {
  const html = await invoke<string>('print_data');
  const page = new DOMParser().parseFromString(html, 'text/html');
  for (const attr of page.documentElement.attributes) document.documentElement.setAttribute(attr.name, attr.value);
  document.title = page.title;
  document.head.append(...page.querySelectorAll('head style'));
  document.body.replaceWith(page.body);
  // WKWebView's PDF API captures a rectangle. Flow the document into A4
  // columns (in PostScript points) so a page boundary does not split lines.
  const mac = navigator.platform.startsWith('Mac');
  if (mac) {
    const sheet = document.createElement('style');
    sheet.textContent = `
      body.itypora-export { width:595px; padding:45px 51px; box-sizing:border-box }
      .itypora-export .editor-surface { min-height:0 }
      .itypora-export #write { column-count:1; column-fill:auto; column-gap:102px;
        width:493px !important; max-width:none !important; height:752px !important;
        margin:0 !important; padding:0 !important; }
      #write :is(h1,h2,h3,h4,h5,h6) { break-after:avoid }
      #write :is(pre,blockquote,table,tr,img,svg,.md-diagram-panel,mjx-container,.md-alert) { break-inside:avoid }
    `;
    document.head.append(sheet);
  }
  await Promise.all(Array.from(document.images, image => image.decode().catch(() => undefined)));
  await document.fonts.ready;
  document.body.getBoundingClientRect();
  const width = document.querySelector<HTMLElement>('#write')?.scrollWidth ?? 0;
  const pages = mac ? Math.max(1, Math.ceil((width + 102) / 595)) : 1;
  await invoke('print_ready', { pages });
}
void printDocument();
