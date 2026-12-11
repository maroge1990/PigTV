// node rec.js file.html seconds out.webm
const {chromium}=require('playwright');const fs=require('fs'),path=require('path');
(async()=>{const [f,secs,out]=process.argv.slice(2);const b=await chromium.launch();
const p0=await b.newPage();await p0.goto('file://'+path.resolve(f));const bb=await (await p0.$('#board')).boundingBox();await p0.close();
const W=Math.ceil(bb.width/2)*2,Hh=Math.ceil(bb.height/2)*2;
const ctx=await b.newContext({viewport:{width:W,height:Hh},recordVideo:{dir:'/tmp/mo/vid',size:{width:W,height:Hh}}});
const p=await ctx.newPage();await p.goto('file://'+path.resolve(f));await p.waitForTimeout(+secs*1000);
await p.screenshot({path:out.replace(/\.webm$/,'.png')});
const v=p.video();await ctx.close();fs.renameSync(await v.path(),out);await b.close();console.log(W,Hh)})();
