// Windows integration tests exercise the actual WebView2 host, including second-instance launches.
// Build with --features integration. Only the test build redirects export dialogs to its private profile.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const executable=path.resolve(process.argv[2]||'src-tauri/target/debug/itypora.exe');
const root=path.resolve('test-results');
await fs.mkdir(root,{recursive:true});
const dir=await fs.mkdtemp(path.join(root,'tauri-'));
const profile=path.join(dir,'profile');
const initial=path.join(dir,'导航 中文 #% 文档.md');
const second=path.join(dir,'第二篇.markdown');
const provided=process.argv[3];
const paragraphs='示例文字。\r\n\r\n'.repeat(40);
const anchors=provided?['gaps','overview','flows','code','source','channel','script','delivery','tables','logs','checks']:['first','second','中文'];
const original=provided?await fs.readFile(provided,'utf8'):['# 示例', '[第一章](#first) · [第二章](#second) · [中文](#%E4%B8%AD%E6%96%87)','![图片](pixel.png)','~~~html\r\n<a id="first"></a>\r\n~~~',paragraphs,'<a id="first"></a>\r\n## 开篇说明',paragraphs,"<a id='second'></a>\r\n## 第二章说明",paragraphs,'<a name="中文"></a>\r\n## 中文说明',paragraphs].join('\r\n\r\n');
await fs.writeFile(initial,original);
await fs.writeFile(second,'# Second\n\nuntouched\n');
await fs.copyFile('examples/markdown-test-assets/sample.png',path.join(dir,'pixel.png'));
const portServer=net.createServer();
portServer.listen(0,'127.0.0.1');
await once(portServer,'listening');
const port=portServer.address().port;
portServer.close();
const env={...process.env,ITYPORA_TEST_USER_DATA:profile,WEBVIEW2_USER_DATA_FOLDER:path.join(dir,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port};
const launch=file=>spawn(executable,[file],{cwd:dir,env,windowsHide:true,stdio:'inherit'});
let browser;
const start=Date.now();
const app=launch(initial);
const errors=[];
const pages=()=>browser.contexts().flatMap(c=>c.pages()).filter(p=>!p.isClosed()&&p.url().includes('tauri.localhost'));
const observe=page=>{
  page.on('console',m=>{if (m.type()==='error'||m.type()==='warning') console.log(m.type(),m.text().slice(0,200));});
  page.on('pageerror',e=>{console.error(e.message);errors.push(e.message);});
  page.setDefaultTimeout(12000);
};
const waitFor=async (fn,timeout=30000)=>{
  const end=Date.now()+timeout;
  while(Date.now()<end){const result=await fn();if(result)return result;await delay(120);}
  throw new Error('Timed out: '+fn.toString().slice(0,120));
};
try{
  browser=await waitFor(async()=>{
    if(app.exitCode!==null) throw new Error('ITypora exited: '+app.exitCode);
    return chromium.connectOverCDP('http://127.0.0.1:'+port,{timeout:2500}).catch(()=>null);
  },90000);
  browser.contexts().forEach(c=>c.on('page',observe));
  const page=await waitFor(()=>pages()[0]);
  observe(page);
  await expect(page.locator('#write')).toBeVisible({timeout:30000});
  await expect(page.locator('#document-name')).toHaveText(path.basename(initial),{timeout:30000});
  console.log('PASS startup',Date.now()-start,'ms, pid',app.pid);
  if (!provided) {
    // Switch in the same JS task as an edit, before either the mutation observer
    // or Vditor's delayed input callback can run. The very first edit matters.
    const probe=path.join(dir,'instant.md');
    const text='# Test\r\n\r\nFirst line\r\n\r\n[unchanged](<a b.md>)\r\n';
    await fs.writeFile(probe,text);
    await once(launch(probe),'exit');
    const quick=await waitFor(()=>pages().find(p=>p!==page));
    await expect(quick.locator('#write p').first()).toBeVisible({timeout:30000});
    await expect(quick.locator('#protyleMathJaxScript')).toHaveCount(0);
    await quick.evaluate(()=>{
      const writing=document.querySelector('#write');
      const node=writing.querySelector('p').firstChild;
      writing.focus();
      getSelection().collapse(node,node.textContent.length);
      if(!document.execCommand('insertText',false,'!')) throw new Error('insert failed');
      document.querySelector('footer [data-action="source"]').click();
    });
    await expect(quick.locator('.CodeMirror')).toBeVisible();
    expect(await quick.locator('.CodeMirror').evaluate(el=>el.CodeMirror.getValue())).toBe(text.replaceAll('\r','').replace('line','line!'));
    await quick.keyboard.press('Control+s');
    await expect(quick.locator('#dirty-dot')).toBeHidden();
    expect(await fs.readFile(probe,'utf8')).toBe(text.replace('line','line!'));
    // Add the first formula after startup. Export immediately without scrolling
    // to any of the diagrams, while the background renderer is still queued.
    await quick.keyboard.press('Control+End');
    await quick.keyboard.insertText('\n$x^2$\n\n'+'paragraph\n\n'.repeat(100)+'~~~mermaid\ngraph TD\nA-->B\n~~~\n\n~~~mermaid\ngraph TD\nC-->D\n~~~\n');
    await quick.keyboard.press('Control+Home');
    await quick.keyboard.press('Control+Slash');
    await expect(quick.locator('#write')).toBeVisible();
    await quick.evaluate(()=>{
      const button=document.createElement('button');
      button.dataset.action='export-html';
      document.body.append(button);
      button.click();
      button.remove();
    });
    const htmlPath=path.join(profile,'export.html');
    await expect(quick.locator('#toast')).toHaveText('已导出到 '+htmlPath,{timeout:60000});
    const html=await fs.readFile(htmlPath,'utf8');
    expect(html.match(/<svg\b[^>]*aria-roledescription=/g)).toHaveLength(2);
    expect(html).toContain('<mjx-container');
    await quick.keyboard.press('Control+s');
    await expect(quick.locator('#dirty-dot')).toBeHidden();
    await quick.keyboard.press('Control+w');
    await waitFor(()=>quick.isClosed());
    await page.bringToFront();
    console.log('PASS immediate edit and source switch, CRLF preservation, lazy math, offscreen diagram export');
  }
  if (!provided) await expect.poll(()=>page.locator('#write img').first().evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
  for(const mode of ['ir','wysiwyg']){
    if(mode==='wysiwyg') await page.evaluate(()=>window.desktop.preferencesCommand('save',{mode:'wysiwyg'}));
    await expect(page.locator('.vditor-'+mode+' #write h1').first()).toBeVisible({timeout:30000});
    for(const [i,id] of anchors.entries()){
      const title=provided?['需求差异','六章速查','流程图索引','代码位置','组织和车源','两条渠道','生成和确认','顾问与欧拉','表字段','日志排查','验证边界'][i]:['第一章','第二章','中文'][i];
      const link=page.locator('#write .vditor-ir__link, #write a').filter({hasText:title}).first();
      await link.click({modifiers:['Control']});
      if(!provided) await expect(page.locator('#write h2').filter({hasText:['开篇说明','第二章说明','中文说明'][i]})).toBeInViewport();
      else await expect.poll(()=>page.evaluate(id=>{
        const root=document.querySelector('#write');
        const anchor=[...root.querySelectorAll('[data-type="html-inline"], [data-type="html-block"]')].find(el=>el.textContent.includes('id="'+id+'"')||el.textContent.includes("id='"+id+"'"));
        if(!anchor) return false;
        const rect=anchor.getBoundingClientRect();
        return rect.top>=-10&&rect.top<innerHeight;
      },id)).toBe(true);
    }
    await expect(page.locator('#dirty-dot')).toBeHidden();
    await page.locator('#toast').evaluate(el=>el.textContent='');
    await page.keyboard.press('Control+s');
    await expect(page.locator('#toast')).toContainText('已保存到本地');
    expect(await fs.readFile(initial,'utf8')).toBe(original);
    console.log('PASS',mode,anchors.length,'anchors and unchanged bytes on save');
  }
  await page.keyboard.press('Control+Slash');
  await expect(page.locator('.CodeMirror').first()).toBeVisible();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('draft-one');
  await expect(page.locator('#dirty-dot')).toBeVisible();
  await once(launch(second),'exit');
  const other=await waitFor(()=>pages().find(p=>p!==page));
  await expect(other.locator('#document-name')).toHaveText(path.basename(second),{timeout:30000});
  await expect(page.locator('#dirty-dot')).toBeVisible();
  await once(launch(initial),'exit');
  await delay(800);
  expect(pages()).toHaveLength(2);
  expect(await fs.readFile(initial,'utf8')).toBe(original);
  expect(await fs.readFile(second,'utf8')).toBe('# Second\n\nuntouched\n');
  expect(JSON.parse(await fs.readFile(path.join(profile,'recovery.json'),'utf8')).content).toContain('draft-one');
  console.log('PASS independent second-instance windows, focus on duplicate, isolated draft');
  await page.bringToFront();
  await page.keyboard.press('Control+s');
  await expect(page.locator('#dirty-dot')).toBeHidden();
  expect(await fs.readFile(initial,'utf8')).toContain('draft-one');
  await page.keyboard.press('Control+Slash');
  await expect(page.locator('#write')).toBeVisible({timeout:30000});
  await page.evaluate(()=>window.desktop.preferencesCommand('save',{theme:'night'}));
  for(const p of [page,other]) await expect(p.locator('html')).toHaveAttribute('data-theme','night');
  await page.evaluate(()=>window.desktop.preferencesCommand('save-css','#write { --integration-test: 17px; }'));
  await expect.poll(()=>other.locator('#write').evaluate(el=>getComputedStyle(el).getPropertyValue('--integration-test').trim())).toBe('17px');
  await page.keyboard.press('Control+,');
  await expect(page.locator('#preferences')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#preferences')).toBeHidden();
  console.log('PASS source editing, preferences, shared themes and custom CSS');
  if (!provided) {
    const fixture=path.join(dir,'Compatibility.md');
    await fs.copyFile('examples/Markdown兼容性与显示测试.md',fixture);
    await fs.cp('examples/markdown-test-assets',path.join(dir,'markdown-test-assets'),{recursive:true});
    await once(launch(fixture),'exit');
    const sample=await waitFor(()=>pages().find(p=>p!==page && p!==other));
    await expect(sample.locator('#write svg[aria-roledescription]')).toHaveCount(8,{timeout:60000});
    await expect(sample.locator('#write mjx-container')).toHaveCount(10,{timeout:30000});
    await expect.poll(()=>sample.locator('#write img').evaluateAll(images=>images.filter(img=>img.naturalWidth>0).length)).toBe(3);
    console.log('PASS Markdown compatibility sample with 8 diagrams, 10 formulas and 3 local images');
    const code=sample.locator('#write .md-fences').filter({hasText:'function greet'}).first();
    await code.hover();
    await code.locator('.vditor-copy [role="button"]').click();
    await expect(code.locator('.vditor-copy [role="button"]')).toHaveAttribute('aria-label','已复制');
    await sample.evaluate(()=>{
      const paste=document.createElement('textarea');
      paste.id='verify-copy';
      document.body.append(paste);
      paste.focus();
    });
    await sample.keyboard.press('Control+v');
    await expect.poll(()=>sample.locator('#verify-copy').evaluate(el=>el.value.includes('function greet'))).toBe(true);
    await sample.locator('#verify-copy').evaluate(el=>el.remove());
    console.log('PASS copy code as plain text');
    for(const kind of ['html','pdf']){
      const target=path.join(profile,'export.'+kind);
      await sample.evaluate(kind=>{
        const button=document.createElement('button');
        button.dataset.action='export-'+kind;
        document.body.append(button);
        button.click();
        button.remove();
      },kind);
      await expect(sample.locator('#toast')).toHaveText('已导出到 '+target,{timeout:60000});
      const bytes=await fs.readFile(target);
      if(kind==='pdf') {
        expect(bytes.subarray(0,5).toString()).toBe('%PDF-');
        expect(bytes.includes('/Outlines')).toBe(true);
      } else {
        expect(bytes.toString().match(/src="data:image\/png;base64,/g)).toHaveLength(3);
        const html=bytes.toString();
        expect(html).not.toContain('<script');
        expect(html.slice(html.indexOf('<body'))).not.toContain('contenteditable=');
      }
      console.log('PASS',kind,'export',bytes.length,'bytes');
    }
    await sample.keyboard.press('Control+w');
    await waitFor(()=>sample.isClosed());
    await page.bringToFront();
  }
  await page.keyboard.press('Control+n');
  const blank=await waitFor(()=>pages().find(p=>p!==page && p!==other));
  await expect(blank.locator('#write')).toBeVisible({timeout:30000});
  await blank.keyboard.press('Control+w');
  await waitFor(()=>blank.isClosed());
  expect(pages()).toHaveLength(2);
  console.log('PASS new/close window');
  expect(errors).toEqual([]);
} catch(error) {
  if(browser) for(const p of pages())console.log('page',p.url(),await p.locator('#toast').textContent({timeout:1000}).catch(()=>null),await p.title().catch(()=>null));
  throw error;
} finally {
  if(browser) {
    for(const p of pages()) if (await p.locator('#dirty-dot').isHidden().catch(()=>false)) {
      await Promise.race([p.evaluate(()=>window.desktop?.close()).catch(()=>{}),delay(1200)]);
    }
    await browser.close().catch(()=>{});
  }
  if(app.exitCode===null)app.kill();
}
