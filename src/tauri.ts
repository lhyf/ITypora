import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import type { SettingsSnapshot } from './settings-types';
import { menuTemplate, type Item } from './menu.mjs';

type Desktop = NonNullable<Window['desktop']>;
type Snapshot = Omit<SettingsSnapshot,'themes'> & { themes: Array<SettingsSnapshot['themes'][number] & {fileName: string}> };
type Css = { text:string; compiled:boolean };
type View = Record<string,boolean|string>;

async function call<T = any>(operation:string,payload:unknown=null):Promise<T> {
  try { return await invoke<T>('rpc', { operation, payload }); }
  catch (error) { throw new Error(String(error)); }
}

function report(error:unknown) {
  console.error(error);
  window.dispatchEvent(new CustomEvent('desktop-error', { detail: String(error) }));
}

async function resolve(reference:string, from:string) {
  const path = decodeURIComponent(reference.split(/[?#]/)[0]).replaceAll('\\', '/');
  if (/^\/|:/.test(path)) throw new Error('仅支持主题文件夹内的相对资源路径');
  const parts = from.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error('主题资源不能超出所选 CSS 所在的文件夹');
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

async function compile(name:string, file:Css) {
  if (file.compiled) return { css:file.text, warnings:[] as string[] };
  const { compileTheme } = await import('./theme-compiler.mjs');
  return compileTheme(name, {
    resolve,
    load:async target => target === name ? file.text : (await call<Css>('theme-read',{ name:target })).text,
    embed:async (reference,from) => call<string>('theme-read',{ name:await resolve(reference,from),asset:true })
  });
}

function bridge():Desktop {
  const win = getCurrentWebviewWindow();
  let section:(name:string)=>void, preferences:(snapshot:SettingsSnapshot)=>void;
  let recent:string[] = [], themes:Snapshot['themes'] = [], view:View = {}, loaded=false, mac=false;
  let lastMenu='', lastView='', menuQueue=Promise.resolve(), checkingUpdates=false, zoom=0;
  let shortcuts:Item[]=[];
  const registrations:Promise<unknown>[]=[];
  function subscribe<T>(event:string, callback:(data:T)=>void) {
    const registration = win.listen<T>(event, e => callback(e.payload));
    registrations.push(registration);
    return () => void registration.then(stop => stop());
  }
  function renderMenu() {
    if (!loaded) return;
    const spec=menuTemplate(themes,recent,{...view,checkingUpdates},mac);
    const key=JSON.stringify(spec);
    if (key===lastMenu) return;
    lastMenu=key;
    const items=(list:Item[]):Item[]=>list.flatMap(item=>item.submenu ? items(item.submenu) : item.accelerator && item.enabled!==false ? [item] : []);
    shortcuts=items(spec);
    menuQueue=menuQueue.then(async()=>{
      if (key===lastMenu) await call('menu',spec);
    }).catch(report);
  }

  // Document changes are batched for recovery. Every file operation first drains
  // the latest editor snapshot, including changes still in Vditor's debounce.
  let pending:{content:string;dirty:boolean}|undefined;
  let timer:number|undefined, writes=Promise.resolve();
  function flush() {
    clearTimeout(timer); timer=undefined;
    const update=pending;
    if (update) {
      pending=undefined;
      writes=writes.catch(()=>{}).then(()=>call<void>('update',update)).catch(error=>{
        pending ??= update;
        throw error;
      });
    }
    return writes;
  }
  const operation=async(name:string,value?:unknown)=>{await flush(); return call(name,value);};

  // Only the selected stylesheet is sent to the WebView. Reuse it for unrelated
  // preference changes, and reload it after editing or refreshing the theme folder.
  let cache:{id:string;css:string;base:string;warnings:string[]}|undefined;
  let themeQueue:Promise<unknown>=Promise.resolve();
  function serialized<T>(task:()=>Promise<T>) {
    const next=themeQueue.then(task,task);
    themeQueue=next;
    return next;
  }
  async function hydrate<T extends Snapshot>(snapshot:T, refresh=false):Promise<T> {
    themes=snapshot.themes;
    const current=themes.find(t=>t.id===snapshot.settings.theme);
    if (refresh || !cache || cache.id!==current?.id) {
      await call('theme-begin',false);
      try {
        const read=async(name:string, optional=true)=>{
          try {
            const data=await call<Css|null>('theme-read',{name,optional});
            return data ? await compile(name,data) : { css:'',warnings:[] as string[] };
          } catch(error) {
            snapshot.themeErrors.push(name+'：'+String(error));
            return { css:'',warnings:[] as string[] };
          }
        };
        const base=(await read('base.user.css')).css;
        snapshot.baseCss=base;
        if (current) {
          const main=await read(current.fileName,false);
          const user=await read(current.fileName.slice(0,-4)+'.user.css');
          cache={id:current.id,base,css:[main.css,base,user.css].join('\n'),warnings:[...main.warnings,...user.warnings]};
        } else cache=undefined;
      } finally { await call('theme-end'); }
    }
    if (cache && current) {
      snapshot.baseCss=cache.base;
      current.css=cache.css;
      current.warnings=cache.warnings;
    }
    renderMenu();
    return snapshot;
  }
  async function change(name:string,value?:unknown) {
    let snapshot:Snapshot;
    let warnings:string[]=[];
    if (name==='import') {
      const file=await call<string|null>('theme-begin',true);
      if (!file) return null;
      try {
        const result=await compile(file,await call('theme-read',{name:file}));
        warnings=result.warnings;
        snapshot=await call('install',result.css);
      } finally { await call('theme-end'); }
    } else {
      if (name==='save-css') {
        await call('theme-begin',false);
        try { await compile('base.user.css',{text:String(value),compiled:false}); }
        finally { await call('theme-end'); }
      }
      snapshot=await call(name==='save'?'save-preferences':name,value);
    }
    const next=await hydrate(snapshot,name!=='save' && name!=='get');
    const theme=next.themes.find(t=>t.id===next.settings.theme);
    if (theme) theme.warnings.push(...warnings);
    if (name!=='get') preferences(next);
    return next;
  }

  subscribe<string>('drop-error', report);
  subscribe<string>('paste-plain',text=>{
    document.execCommand('insertText',false,text);
  });
  subscribe<{sender:string;snapshot:Snapshot;refresh:boolean}>('preferences-changed',data=>{
    if (data.sender!==win.label) void serialized(async()=>preferences(await hydrate(data.snapshot,data.refresh))).catch(report);
  });
  return {
    initialize:async()=>{
      await Promise.all(registrations);
      const initial=await call<Awaited<ReturnType<Desktop['initialize']>> & Snapshot>('initialize');
      mac=initial.platform==='darwin';
      if (initial.platform==='win32' && window.desktop) {
        window.desktop.copyCode=text=>call<void>('copy-code',text);
      }
      recent=initial.recent;
      return serialized(()=>hydrate(initial));
    },
    ready:()=>{ loaded=true;renderMenu();void call('ready').catch(report); },
    onRecent:cb=>{subscribe<string[]>('recent-changed',files=>{recent=files;cb(files);renderMenu();});},
    onOpenFile:cb=>subscribe('open-file',cb),
    onPreferences:cb=>{preferences=cb;},
    onPreferencesSection:cb=>{section=cb;},
    openPreferences:async name=>section(name),
    preferencesCommand:(name,value)=>serialized(async()=>{
      if (['read-css','gallery','folder'].includes(name)) return call(name==='folder'?'folder-themes':name);
      return await change(name,value) ?? change('get');
    }),
    savePreferences:update=>serialized(async()=>{const snapshot=await hydrate(await call<Snapshot>('save-preferences',update));preferences(snapshot);return snapshot;}),
    importTheme:()=>serialized(async()=>{
      const snapshot=await change('import');
      return snapshot?.themes.find(t=>t.id===snapshot.settings.theme)??null;
    }),
    open:file=>operation('open',file),
    openDropped:async()=>{throw new Error('请拖入本地 Markdown 或文本文件。');},
    folder:()=>operation('folder'),
    newDocument:()=>operation('new'),
    save:saveAs=>operation('save',Boolean(saveAs)),
    exportTarget:kind=>operation('export-target',kind),
    exportWrite:html=>call('export-write',html),
    close:()=>operation('close'),
    update:(content,dirty)=>{
      pending={content,dirty};
      timer??=window.setTimeout(()=>void flush().catch(report),750);
    },
    view:next=>{
      const key=JSON.stringify(next);
      if (key===lastView) return;
      lastView=key;
      view=next;
      renderMenu();
    },
    onAction:callback=>{
      async function dispatch(action:string) {
        if (action==='check-updates') {
          if (checkingUpdates) return;
          checkingUpdates=true;renderMenu();
          try { await call(action); } finally { checkingUpdates=false;renderMenu(); }
        } else if (action==='togglefullscreen') await win.setFullscreen(!await win.isFullscreen());
        else if (['resetZoom','zoomIn','zoomOut'].includes(action)) {
          zoom=action==='resetZoom'?0:Math.min(8,Math.max(-6,zoom+(action==='zoomIn'?1:-1)));
          await win.setZoom(1.2**zoom);
        } else await callback(action);
      }
      const run=(action:string)=>void dispatch(action).catch(report);
      // WebViews that receive a key before the native menu must not run their
      // browser command (e.g. Ctrl+S would open the web page save dialog).
      window.addEventListener('keydown',event=>{
        if (event.isComposing || !loaded) return;
        const key=({Equal:'=',Minus:'-',BracketLeft:'[',BracketRight:']',Comma:',',Slash:'/',Backquote:'`'} as Record<string,string>)[event.code] || event.code.replace(/^(Key|Digit)/,'') || event.key.toUpperCase();
        const shortcut=[event.ctrlKey||event.metaKey?'CmdOrCtrl':'',event.altKey?'Alt':'',event.shiftKey?'Shift':'',key].filter(Boolean).join('+');
        const item=shortcuts.find(it=>it.accelerator===shortcut);
        if (item) {
          event.preventDefault();event.stopImmediatePropagation();
          run(item.id||item.role!);
        }
      },true);
      return subscribe('action',run);
    }
  };
}
if (isTauri()) window.desktop=bridge();
