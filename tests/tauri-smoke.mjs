import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';

// Exercise the installed WebView without a browser debug port on hosted runners.
const root=await fs.mkdtemp(path.join(os.tmpdir(),'itypora-native-'));
const file=path.join(root,'Smoke.md');
const other=path.join(root,'Window.md');
const original='# Title\n\n[Jump](#first)\n\n'+'Sample.\n\n'.repeat(45)+'<a id="first"></a>\n## Destination\n\n'+'Text.\n\n'.repeat(50);
await fs.writeFile(file,original);
await fs.writeFile(other,'# Independent\n');
const profile=path.join(root,'profile');
const executable=process.platform==='win32'?'itypora.exe':'itypora';
const app=spawn(path.resolve('src-tauri/target/debug',executable),[file],{
  env:{...process.env,ITYPORA_TEST_USER_DATA:profile,ITYPORA_SMOKE:'1',WEBVIEW2_USER_DATA_FOLDER:path.join(root,'wv')},
  stdio:'inherit',timeout:150000,windowsHide:true
});
const [code,signal]=await once(app,'exit');
assert.equal(code,0,'Native smoke test exited with '+(signal||code));
assert.equal(await fs.readFile(file,'utf8'),original);
assert.equal(await fs.readFile(other,'utf8'),'# Independent\n');
const pdf=await fs.readFile(path.join(profile,'export.pdf'));
assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
assert.ok((await fs.readFile(path.join(profile,'export.html'),'utf8')).includes('Destination'));
console.log('PASS native WebView, anchors, independent windows, byte-preserving save, HTML and PDF');
