import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';

// Neither WebKitGTK nor WKWebView provides WebView2's CDP endpoint. Use
// a test-only WebView initialization hook in the integration build instead.
const root=await fs.mkdtemp(path.join(os.tmpdir(),'itypora-native-'));
const file=path.join(root,'Smoke.md');
const other=path.join(root,'Window.md');
const original='# Title\n\n[Jump](#first)\n\n'+'Sample.\n\n'.repeat(45)+'<a id="first"></a>\n## Destination\n\n'+'Text.\n\n'.repeat(50);
await fs.writeFile(file,original);
await fs.writeFile(other,'# Independent\n');
const profile=path.join(root,'profile');
const app=spawn(path.resolve('src-tauri/target/debug/itypora'),[file,other],{
  env:{...process.env,ITYPORA_TEST_USER_DATA:profile,ITYPORA_SMOKE:'1'},stdio:'inherit',timeout:150000
});
const [code]=await once(app,'exit');
assert.equal(code,0);
assert.equal(await fs.readFile(file,'utf8'),original);
assert.equal(await fs.readFile(other,'utf8'),'# Independent\n');
const pdf=await fs.readFile(path.join(profile,'export.pdf'));
assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
console.log('PASS native WebKit, anchors, independent windows, byte-preserving save and PDF');
