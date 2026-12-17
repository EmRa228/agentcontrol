import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(process.env.BROWSER_DEPS+'/package.json');
const {chromium}=require('playwright');
const binary=(await import(require.resolve('@sparticuz/chromium'))).default;
const b=await chromium.launch({args:binary.args,executablePath:await binary.executablePath()});
const server=spawn(process.env.PYTHON||'python3',['tests/loopback.py'],{stdio:['pipe','pipe','inherit']});
try{
 const base=(await once(server.stdout,'data'))[0].toString().trim();assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
 const page=await b.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(/content security policy/i.test(m.text()))errors.push(m.text());});
 page.setDefaultTimeout(6000);
 assert.equal((await page.goto(base+'/oc/')).status(),401);
 const res=await page.request.post(base+'/api/auth/login',{data:{password:'fixture-passphrase'}});assert.equal(res.status(),200);
 const project=await page.request.post(base+'/api/opencode/open/example');assert.equal(project.status(),200);
 await page.goto(base+'/oc/server/example/session/test');await page.reload();await page.waitForFunction(()=>window.loaded);
 const messages=await page.evaluate(()=>Promise.all([new Promise((resolve,reject)=>{const e=new EventSource('/oc/global/event');e.onmessage=m=>{e.close();resolve(m.data)};e.onerror=()=>reject(Error('SSE'));}),new Promise((resolve,reject)=>{const ws=new WebSocket(location.origin.replace('http:','ws:')+'/oc/api/pty/pty_test/connect');ws.onopen=()=>ws.send('echo');ws.onmessage=m=>resolve(m.data);ws.onerror=()=>reject(Error('WebSocket'));})]));
 assert.deepEqual(messages,['connected','echo']);assert.deepEqual(errors,[]);console.log('PASS authenticated project without Cursor key, session reload, assets, SSE, WebSocket');
}finally{server.stdin.end();await b.close();}
