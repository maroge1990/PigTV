const {chromium}=require('playwright');
(async()=>{const b=await chromium.launch();for(const f of process.argv.slice(2)){const p=await b.newPage({viewport:{width:1200,height:800},deviceScaleFactor:1});await p.goto('file://'+f);const el=await p.$('body > div');await el.screenshot({path:f.replace(/\.html$/,'.png')});}await b.close();})();
