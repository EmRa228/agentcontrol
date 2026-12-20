// Only invoked by probe.py. No real user data, no off-origin browser requests.
const req = require('module').createRequire(process.env.BROWSER_DEPS+'/package.json');
const {chromium} = req('playwright');
const {base,password,project}=JSON.parse(require('fs').readFileSync(0,'utf8'));
(async()=>{
  const bin=(await import(req.resolve('@sparticuz/chromium'))).default;
  const browser=await chromium.launch({args:bin.args,executablePath:await bin.executablePath()});
  try{
    const ctx=await browser.newContext({httpCredentials:{origin:base,username:'opencode',password},serviceWorkers:'block'});
    for(const [mode,path] of [['strip','/oc/?directory='+encodeURIComponent(project)],['root','/?directory='+encodeURIComponent(project)],['direct','/oc/']]){
      const p=await ctx.newPage(), counts={js:0,css:0,api:0,failed:0,errors:0,projectRequests:0,outsidePrefix:0};
      await p.route('**/*',r=>{
        const u=new URL(r.request().url());
        if(u.origin!==base)return r.abort();
        if(mode==='strip'){
          if(!u.pathname.startsWith('/oc/')){counts.outsidePrefix++;return r.abort()}
          u.pathname=u.pathname.slice(3);
        }
        return r.continue({url:u.href,headers:{...r.request().headers(),authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')}});
      });
      p.on('response',r=>{
        const u=new URL(r.url());
        if(r.status()>=400)counts.failed++;
        if(r.headers()['content-type']?.includes('javascript'))counts.js++;
        if(r.headers()['content-type']?.includes('text/css'))counts.css++;
        if(u.pathname.includes('/api/'))counts.api++;
        if(decodeURIComponent(u.search).includes(project)&&u.pathname.includes('/api/'))counts.projectRequests++;
      });
      p.on('pageerror',()=>counts.errors++);
      await p.goto(base+path,{waitUntil:'domcontentloaded',timeout:15000});
      await p.waitForFunction(()=>document.querySelector('[contenteditable=true],textarea')!==null,null,{timeout:7000}).catch(()=>{});
      if(mode!=='direct')await p.waitForFunction(()=>document.body.innerText.includes('ac-probe-project'),null,{timeout:6000}).catch(()=>{});
      const text=await p.locator('body').innerText();
      console.log(mode,counts,
        {textLength:text.length,projectVisible:text.includes('ac-probe-project'),editor:await p.locator('[contenteditable=true],textarea').count(),buttons:await p.locator('button').count()});
      await p.close();
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e.name);process.exitCode=1});
