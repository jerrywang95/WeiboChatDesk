// node tests/scroll_stress.js [4000 10000 20000] — isolated, real-time headless benchmark.
"use strict";
const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
const { findChrome, spawnHeadlessChrome } = require("./_chrome");
const read = name => fs.readFileSync(path.join(__dirname, "../frontend", name), "utf8");
const source = process.env.WCD_BENCH_JS ? fs.readFileSync(process.env.WCD_BENCH_JS, "utf8") : read("app.js");
async function scenario(n, merge, memoryOnly) {
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const check = (ok, label) => { if (!ok) throw Error(label); };
  const stats = a => {
    a.sort((x,y) => x-y);
    return [0.5,0.95].map(p => +a[Math.floor(a.length*p)].toFixed(3));
  };
  S.current = 111;
  S.groups = [{gid:111,name:"A",unread:merge?n/2:n},{gid:222,name:"B",unread:merge?n/2:0}];
  S.merge = merge; S.mergeGids = [111,222]; S.read = {}; S.hasMore = false;
  S.items = Array.from({length:n}, (_,i) => ({
    mid:String(i+1),id:i+1,gid:merge && i%2 ? 222 : 111,ts:1700000000000+i*1000,
    sender_id:1+i%4,sender_name:"测试",text:"离线滚动样本 "+i+" 内容".repeat(i%17),media_type:0,kind:"normal"
  }));
  S.mids = new Set(S.items.map(m=>m.mid));
  if(memoryOnly){
    const sample=async()=>{
      await frame(); await frame(); window.gc(); window.gc();
      return {count:S.items.length,heapMiB:+(performance.memory.usedJSHeapSize/1048576).toFixed(2),
        renderer:await (await fetch("/memory")).json()};
    };
    const hydrate=(m,i)=>{
      const text=m.text+"本地模拟聊天消息".repeat(30);
      return JSON.parse(JSON.stringify({...m,text,own_text:text,raw_text:i%5?text:"原文"+text,
        images:[],cards:[],links:[],recall_mids:[],avatar:"/avatar/"+m.sender_id+"?t="+"a".repeat(150)}));
    };
    // Simulate pages arriving while the reader remains at the start.
    const sourceRows=S.items;
    S.items=[];S.mids=new Set();
    for(let i=0;i<n;i+=100){
      const page=sourceRows.slice(i,i+100).map((m,j)=>hydrate(m,i+j));
      page.forEach(m=>S.mids.add(m.mid));
      if(!i){S.items=page.slice();renderAll(S.items);}
      else mergeLiveItems(page,false);
      if(i%2000===0) await frame();
    }
    sourceRows.length=0;
    sc.scrollTop=sc.scrollHeight;windowScroll();
    S.userAwayBottom=false;
    const unread=await sample();
    check(S.items.length===n && S.items.every((m,i)=>m.raw_text===(i%5?m.text:"原文"+m.text) && m.own_text===m.text),"text changed");
    S.read={111:S.items.at(-1).ts,222:S.items.at(-1).ts};
    if(typeof releaseHistory==="function"){
      queueHistoryRelease(currentWindow());
      await new Promise(r=>setTimeout(r,1450));
      check(S.items.length===2048,"idle reclaim failed "+S.items.length);
    }
    return {n,merge,unread,read:await sample()};
  }
  const start=performance.now();
  const settle = () => { if(typeof windowScroll==="function") windowScroll(); };
  renderAll(S.items);
  void sc.scrollHeight;
  const buildMs=Math.round(performance.now()-start);
  await frame(); await frame();
  const initialNodes = listEl.getElementsByTagName("*").length;
  const renderer = await (await fetch("/memory")).json();
  if (!sc.clientHeight || sc.scrollHeight < 10000) throw Error("invalid viewport");
  const results = [];
  for (const up of [false,true]) {
    pillClearHold(false); pillClearPending();
    sc.scrollTop = up ? sc.scrollHeight : 160;
    await frame(); await frame();
    if (up) armPillHold(n, "1"); else pillAdd(S.items);
    let prev = performance.now();
    const frames = [], work = [];
    for (let k=0;k<66;k++) {
      sc.scrollTop += up ? -96 : 96;
      await frame();
      const now = performance.now();
      if (k>=6) frames.push(now-prev);
      prev = now;
      if (k>=6) work.push(window.lastCost);
    }
    const state = window.__wcd.pillDbg();
    check(work.every(Number.isFinite), "missing refresh timing");
    if (up ? !state.passed : !state.pending || state.pending===n) throw Error(JSON.stringify(state));
    results.push({n,merge,up,frames:stats(frames),refresh:stats(work),pending:state.pending,passed:state.passed});
    // Compare the optimized path against a full DOM scan outside the timed section.
    const fold = sc.getBoundingClientRect().bottom + 1;
    const pending = new Set();
    for (const node of listEl.querySelectorAll(".msg[data-mid]")) {
      const r = node.getClientRects()[0];
      if (r && r.bottom > fold) pending.add(node.dataset.mid);
    }
    const actual = up ? pillHold.passed : pillPending;
    const maxMounted = Math.max(...Array.from(listEl.querySelectorAll(".msg[data-mid]"),e=>Number(e.dataset.mid)));
    for(let i=maxMounted+1;i<=n;i++) pending.add(String(i));
    check(actual.size === pending.size && [...pending].every(mid => actual.has(mid)), "wrong boundary "+JSON.stringify({state,maxMounted,expected:pending.size,up}));
    sc.scrollTop += up ? 400 : -400;
    pillRefresh();
    check(actual.size === pending.size, "reverse scroll changed count");
  }
  if (!merge) {
    pillClearHold(false); pillClearPending();
    sc.scrollTop = 160;
    settle();
    const nodes = listEl.querySelectorAll(".msg[data-mid]");
    const target = nodes[50], mid = target.dataset.mid;
    target.style.display = "none";
    pillAdd(S.items);
    sc.scrollTop = nodes[60].getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
    pillRefresh();
    check(pillPending.has(mid), "hidden message was consumed");
    target.style.display = "";
    pillRefresh();
    check(!pillPending.has(mid), "expanded message not remeasured");
    const next = nodes[100].cloneNode(true);
    nodes[100].replaceWith(next);
    pillRefresh();
    check(pillNodes.get(next.dataset.mid) === next, "detached node retained");
    S.read[111] = S.items[120].ts;
    pillRefresh();
    check(!pillPending.has(S.items[120].mid) && pillPending.has(S.items[121].mid), "stale read watermark");
    check(latestTopVisibleIndex() >= 0, "visible message missing");
  }
  // Stable layout, different scroll positions. Include the first cold call separately.
  pillClearHold(false); pillClearPending(); S.read = {};
  const costs = { read:[], locate:[], append:[] };
  function timed(key, fn) {
    const t = performance.now(), result = fn();
    costs[key].push(performance.now()-t);
    return result;
  }
  let all;
  const expected = new Map();
  for (let i=0;i<12;i++) {
    sc.scrollTop = (0.1+i*0.07)*sc.scrollHeight;
    settle();
    all = [...listEl.querySelectorAll(".msg[data-mid]")];
    const read = timed("read",readPositionsByGid);
    const idx = timed("locate",latestTopVisibleIndex);
    const box = sc.getBoundingClientRect();
    let first = Infinity;
    expected.clear();
    for (const el of all) {
      const r=el.getBoundingClientRect(), g=Number(el.dataset.gid);
      if (!r.height) continue;
      if (r.bottom<=box.bottom+0.5) expected.set(g,Math.max(expected.get(g)||0,Number(el.dataset.ts)));
      if (r.bottom>box.top+1 && r.top<box.bottom-1) first=Math.min(first,Number(el.dataset.mid)-1);
    }
    check(Number.isFinite(first) && idx===first && read.size===expected.size && [...expected].every(([g,t])=>read.get(g)===t),"read/locate mismatch "+JSON.stringify({i,idx,first,read:[...read],expected:[...expected]}));
  }
  sc.scrollTop=160;
  settle();
  pillAdd(S.items);
  const anchor=sc.scrollTop;
  for (let i=1;i<=6;i++) {
    const id=n+i, m={...S.items[0], mid:String(id),id,ts:1700000000000+id*1000,sender_id:i+10};
    timed("append",()=>{S.mids.add(m.mid);const tail=mergeLiveItems([m],false);pillAdd([m],tail); void sc.scrollHeight;});
    check(pillPending.has(m.mid) && Math.abs(sc.scrollTop-anchor)<1,"live append moved reading position");
  }
  const warmRead = costs.read.slice(1);
  results.push({n,merge,buildMs,initialNodes,renderer,passes:pillPassN,coldRead:+costs.read[0].toFixed(3),
    meanWarmRead:+(warmRead.reduce((a,b)=>a+b,0)/warmRead.length).toFixed(4),
    read:stats(costs.read),locate:stats(costs.locate),
    append:stats(costs.append),nodes:listEl.getElementsByTagName("*").length,
    heapMiB:Math.round(performance.memory.usedJSHeapSize/1048576)});
  // Assert a second time after layout, including the last batch of arrivals.
  await frame(); await frame();
  const end = S.items.at(-1);
  check(pillPending.has(end.mid), "lost a new unread after settling");
  sc.scrollTop = sc.scrollHeight;
  settle();
  pillRefresh();
  check(!pillPending.size && readPositionsByGid().get(end.gid)===end.ts, "stale tail");
  sc.scrollTop=0;
  settle();
  all = [...listEl.querySelectorAll(".msg[data-mid]")];
  const target = all[60];
  target.classList.add("compact-hidden");
  sc.scrollTop = all[59].getBoundingClientRect().bottom - sc.getBoundingClientRect().bottom + sc.scrollTop + 1;
  const last = readPositionsByGid().get(Number(target.dataset.gid));
  check(last >= Number(target.dataset.ts), "hidden message blocked read prefix");
  target.classList.remove("compact-hidden");
  check(readPositionsByGid().get(Number(target.dataset.gid)) < Number(target.dataset.ts), "unfolded message read too early");
  if(typeof currentWindow==="function" && currentWindow()) {
    // Exercise multiple shifts, not just scrolling inside the first window.
    sc.scrollTop=0; settle();
    pillClearPending(); pillAdd(S.items);
    const drift=[], costs=[], elapsed=[];
    let maxNodes=0, shifted=0, lastFrame=performance.now();
    for(let k=0;k<180;k++){
      const start=currentWindow().start;
      sc.scrollTop += k<100 ? 340 : -340;
      const a=windowAnchor();
      check(a,"blank viewport "+k);
      const t=performance.now();
      settle();
      if(start!==currentWindow().start) {
        shifted++;
        costs.push(performance.now()-t);
        const node=listEl.querySelector('[data-mid="'+a.mid+'"]');
        check(node,"lost anchor "+a.mid);
        drift.push(Math.abs(node.getBoundingClientRect().top-sc.getBoundingClientRect().top-a.top));
      }
      maxNodes=Math.max(maxNodes,listEl.querySelectorAll(".msg").length);
      await frame();
      elapsed.push(performance.now()-lastFrame);lastFrame=performance.now();
    }
    check(shifted>2 && maxNodes<=224 && Math.max(...drift)<2,"shift "+JSON.stringify({shifted,maxNodes,drift}));
    results.push({shifted,maxNodes,drift:Math.max(...drift),shiftMs:stats(costs),longFrames:stats(elapsed),maxFrame:Math.round(Math.max(...elapsed))});
    const key=String(Math.floor(n*0.8));
    const off=pillReveal(key);
    check(off && off.isConnected && off.dataset.mid===key,"offscreen jump");
    const near=off.getBoundingClientRect().top-sc.getBoundingClientRect().top;
    const late={...S.items[4],id:n+9,mid:String(n+9),ts:S.items[4].ts+1};
    S.mids.add(late.mid);mergeLiveItems([late],false);
    const restored=pillNode(key);
    check(Math.abs(restored.getBoundingClientRect().top-sc.getBoundingClientRect().top-near)<2,"late insert drift");
    const total=S.items.length;
    // Grow a short live list across the threshold, pinning an older screen.
    const stream=S.items.slice(0,850);
    if (typeof releaseHistory==="function" && total>=3072) {
      pillClearPending(); pillClearHold(false);
      S.mode="live"; S.userAwayBottom=false; S.read={};
      sc.scrollTop=sc.scrollHeight; settle();
      const view=currentWindow(), bottom=windowAnchor();
      check(!releaseHistory(view),"unread page released");
      S.read={111:end.ts,222:end.ts};
      SHARE.on=true;check(!releaseHistory(view),"selection lost");SHARE.on=false;
      S.jumpStack.push({});check(!releaseHistory(view),"jump state lost");S.jumpStack.pop();
      pillPending.add(S.items[3].mid);
      check(!releaseHistory(view),"pending lost");pillClearPending();
      const savedRead=JSON.stringify(S.read);
      const cut=releaseHistory(view), after=windowAnchor();
      check(cut===total-2048 && S.items.length===2048 && S.mids.size===2048 && S.hasMore,"release failed "+cut);
      check(bottom.mid===after.mid && Math.abs(bottom.top-after.top)<1,"release drift");
      const page=view.items.slice(cut-60,cut), cursor=S.items[0], oldApi=api;
      api=async url=>{
        check(url.includes("before_id="+cursor.id+"&") && url.includes("before_ts="+cursor.ts+"&"),"bad cursor");
        return {items:page};
      };
      try { sc.scrollTop=0; settle(); await loadOlder(); } finally { api=oldApi; }
      check(S.items[0].mid===page[0].mid && S.mids.size===2108 && JSON.stringify(S.read)===savedRead,"history reload failed");
      const lru=boundedCache(2);
      lru.set(1,1).set(2,2); lru.get(1); lru.set(3,3);
      check(lru.size===2 && !lru.has(2),"cache not bounded");
      results.push({cut,reloaded:60});
      S.read={}; S.hasMore=false;
    }
    S.items=stream.slice(0,320);
    S.mids=new Set(S.items.map(m=>m.mid));
    pillClearPending();
    renderAll(S.items);
    sc.scrollTop=2600;
    const initial=windowAnchor();
    for (let i=320;i<stream.length;i+=17) {
      const fresh=stream.slice(i,i+17);
      for(const m of fresh) S.mids.add(m.mid);
      const batch=mergeLiveItems(fresh,false);
      pillAdd(fresh,batch);
    }
    const final=windowAnchor();
    check(initial.mid===final.mid && Math.abs(initial.top-final.top)<2,"stream drift "+JSON.stringify({initial,final}));
    check(pillPending.size===stream.length-320 && pillOldest().mid===stream[320].mid,"stream lost unread");
    check(readPositionsByGid().get(111)<stream[320].ts,"background arrival marked read");
    const firstNew=pillReveal(stream[320].mid);
    check(firstNew?.isConnected && firstNew.dataset.mid===stream[320].mid,"first unread not mounted");
    // Exercise offscreen selection and delivery of an image at the other end.
    enterSharePick();
    togglePickNode(firstNew,false);
    const farther=pillReveal(stream[730].mid);
    togglePickNode(farther,true);
    check(SHARE.sel.size===411 && farther.classList.contains("picked"),"range selection dropped rows");
    exitSharePick();
    const image="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
    for(const i of [10,820]) Object.assign(stream[i],{images:[image],kind:"image",media_type:1});
    for(let i=0;i<stream.length;i+=15) stream[i].text="长文本\n".repeat(20);
    S.items=stream.slice();
    renderAll(S.items);
    const pic=listEl.querySelector(".m-image");
    check(pic,"no image");
    lbBuildGallery(pic);
    check(lbGal.items.length===2 && lbGal.items[1].mid===stream[820].mid,"gallery lost offscreen image");
    const far=pillNode(stream[820].mid);
    check(!!far.querySelector(".m-image"),"missing offscreen media");
    for (let k=0;k<16;k++) {
      sc.scrollTop=(k%2?0.96:0.04)*sc.scrollHeight;
      settle();
      check(windowAnchor(),"empty page after scrollbar drag");
      check(listEl.querySelectorAll(".msg").length<=224,"unbounded nodes");
    }
    const originalDrop=blkDropped;
    try {
      const hidden=new Set(stream.slice(350,500));
      blkDropped=m=>hidden.has(m)||originalDrop(m);
      drawWindow(currentWindow(),425,{mid:stream[425].mid,top:0});
      check(windowAnchor(),"blank window at filtered anchor");
    } finally { blkDropped=originalDrop; }
    S.items=stream.slice(0,30);renderAll(S.items);
    check(!currentWindow() && !listEl.style.paddingTop && !listEl.style.paddingBottom,"short view retained virtual state");
    results.push({total,stream:stream.length,range:411,media:2,drags:16});
    if(n===4000) {
      listEl.classList.add("show-bubble");
      const short="https://t.cn/testPhoto", bili="https://b23.tv/test";
      const links=[{u:bili,l:bili,p:"bilibili"}];
      const rows=stream.slice(0,5).map((m,i)=>({...m,sender_id:i+10,images:[],kind:"normal",media_type:0,text:"测试文本".repeat(18)}));
      Object.assign(rows[0],{kind:"card",text:"https://weibo.com/123456/abc",cards:[
        {kind:"weibo",url:"https://weibo.com/123456/abc",desc:"转发微博 "+short+"。",
         rt:{author:"原博",text:"详见 https://example.org/post?a=1&b=2。"}}]});
      Object.assign(rows[1],{text:"测试视频 "+bili,links});
      Object.assign(rows[2],{text:"不错",own_text:"不错",quote:{author:"甲",text:"测试视频 "+bili},links});
      Object.assign(rows[4],{kind:"minicard",text:rows[0].text,cards:rows[0].cards});
      S.items=rows;
      const title={name:"早鸟",icon:image,since:rows[1].ts,until:rows[3].ts};
      const renewal={...title,since:rows[2].ts};
      const periods=[title,renewal];
      check(!titlesAt(periods,title.since-1).length && titlesAt(periods,title.since)[0]===title &&
        titlesAt(periods,renewal.since).length===1 && titlesAt(periods,renewal.since)[0]===renewal &&
        !titlesAt(periods,title.until).length,"title interval incorrect");
      titleDays.clear();
      const savedApi=api;
      api=async url=>{
        if(!url.startsWith("/api/group_meta?") || !url.includes("title_day=")) return savedApi(url);
        const gid=Number(new URL(url,location.href).searchParams.get("gid"));
        return {periods:Object.fromEntries(rows.filter(m=>m.gid===gid).map(m=>[m.sender_id,periods]))};
      };
      renderAll(rows);
      await new Promise(r=>setTimeout(r,300));
      api=savedApi;
      const find=i=>listEl.querySelector('.msg[data-mid="'+rows[i].mid+'"]');
      refreshGroupMetaUI();
      check(!find(0).querySelector(".m-title-badge") && find(1).querySelector(".m-title-badge") &&
        find(2).querySelectorAll(".m-title-badge").length===1 && !find(3).querySelector(".m-title-badge"),"historical badge rendering");
      const wb=find(0).querySelector(".m-card");
      check(wb.tagName==="DIV" && wb.querySelector(".c-desc a")?.href===short && wb.querySelector(".c-rt-desc a")?.href==="https://example.org/post?a=1&b=2","bare links failed");
      check(wb.querySelectorAll(".c-thumb").length===1 && wb.querySelector(".c-thumb").dataset.large.includes("sinaimg"),"photo missing");
      const dims=[];
      for(const i of [1,2,3]){
        const b=find(i).querySelector(i===3?".m-text":".m-bubble");
        if(i!==3) check(b?.querySelector(".m-card .c-bili-cover"),"no Bilibili cover "+i);
        b.removeAttribute("data-fit");
        const base=b.getBoundingClientRect();
        queueBubbleFit(b);fitBubbles();
        const fitted=b.getBoundingClientRect();
        check(fitted.height<=base.height+.01 && fitted.width<=base.width+1 && fitted.width>0 && b.scrollWidth<=b.clientWidth+1,"invalid bubble "+i);
        dims.push([base.width,fitted.width,base.height,fitted.height]);
      }
      check(dims.some(d=>d[1]<d[0]-5),"no bubble contracted "+JSON.stringify(dims));
      if(!merge) check(dims.slice(0,2).every(d=>d[1]<d[0]-5),"cards failed to contract "+JSON.stringify(dims));
      results.push({dims});
      const long=stream.slice();
      long[400]={...long[400],kind:"card",cards:rows[0].cards,sender_id:777};
      long[410]={...long[410],kind:"minicard",cards:rows[0].cards,sender_id:777};
      S.items=long;
      renderAll(long);
      mountMid(long[400].mid);
      for(const id of [111,222]) S.blacklist[id]={mode:"hide",ids:[777]};
      blkInvalidate();renderAll(long);
      for(const i of [1,410,800,400]){
        mountMid(long[i].mid);
        check(!listEl.querySelector('.msg[data-sid="777"]'),"blocked card returned on window shift");
      }
      S.groups[0].unread=2001; S.groups[1].unread=12345;
      groupListEl.style.width="180px";
      renderGroups();
      const badges=[...groupListEl.querySelectorAll(".g-badge")];
      check(["2001","12345","14346"].every(v=>badges.some(b=>b.textContent===v && b.clientWidth>=b.scrollWidth &&
        b.parentElement.clientWidth>=b.parentElement.scrollWidth)),"sidebar count "+badges.map(b=>b.textContent));
    }
  }
  return results;
}
async function run(n,merge) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(),"wcd-scroll-"));
  if (!Number.isSafeInteger(n) || n<300) throw Error("expected at least 300 messages");
  const js = source
    .replace(/  boot\(\);\s*\}\)\(\);\s*$/, () =>
      `const orig = pillRefresh;
       pillRefresh = () => {const t=performance.now(); orig(); window.lastCost=performance.now()-t;};
       (${scenario})(${n},${merge},${!!process.env.WCD_MEMORY_ONLY}).then(report).catch(e=>report({error:e.stack}));
       })();`);
  if (js===source) throw Error("missing bootstrap hook");
  const done = Promise.withResolvers();
  const srv = http.createServer((req,res)=>{
    if(req.url.startsWith("/api/linkpreview?")){
      const photo=req.url.includes("photo=1");
      res.end(JSON.stringify(photo?{ok:true,image:"https://wx4.sinaimg.cn/bmiddle/test.jpg"}:
        {ok:true,kind:"bilibili",title:"测试视频的标题",author:"甲",duration:20,image:"https://i.example.org/cover.jpg",stats:{view:10}}));
      return;
    }
    if(req.url.startsWith("/api/proxy?")){
      res.setHeader("Content-Type","image/gif");
      res.end(Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=","base64"));return;
    }
    if(req.url==="/memory"){
      // Only inspect the isolated browser's direct renderer children.
      let info=null;
      if(process.platform==="win32" && Number.isInteger(ch.pid)){
        const command = `$r=Get-CimInstance Win32_Process -Filter "ParentProcessId=${ch.pid}" | Where-Object CommandLine -Match '--type=renderer'; if($r){@{wsMiB=[math]::Round(($r|Measure-Object WorkingSetSize -Sum).Sum/1MB);privateMiB=[math]::Round(($r|Measure-Object PrivatePageCount -Sum).Sum/1MB)}|ConvertTo-Json -Compress}`;
        try {info=JSON.parse(require("node:child_process").execFileSync("powershell.exe",
          ["-NoProfile","-NonInteractive","-Command",command],{encoding:"utf8",windowsHide:true,timeout:12000}));} catch{}
      }
      res.end(JSON.stringify(info));return;
    }
    if(req.url==="/report"){
      let data="";req.on("data",d=>data+=d);req.on("end",()=>{res.end();done.resolve(JSON.parse(data));});return;
    }
    const file = {"/":"index.html","/assets/app.js":"app.js","/assets/style.css":"style.css"}[req.url];
    if(!file){res.writeHead(404);res.end();return;}
    res.writeHead(200,{"Content-Type":({"index.html":"text/html","app.js":"text/javascript","style.css":"text/css"})[file]+"; charset=utf-8",
      "Content-Security-Policy":"default-src 'self' data: blob: 'unsafe-inline'; connect-src 'self'"});
    res.end(file==="app.js" ? 'function report(v){fetch("/report",{method:"POST",body:JSON.stringify(v)})}\n'+js : read(file));
  });
  await new Promise(resolve=>srv.listen(0,"127.0.0.1",resolve));
  const ch=spawnHeadlessChrome(findChrome(),["--disable-gpu","--enable-precise-memory-info","--no-first-run","--disable-background-networking",
    ...(process.env.WCD_MEMORY_ONLY?["--js-flags=--expose-gc"]:[]),
    "--window-size=1280,900","--user-data-dir="+dir,"http://127.0.0.1:"+srv.address().port+"/"]);
  const closed=new Promise(r=>ch.on("close",r));
  ch.stderr.on("data",d=>{if(String(d).includes("Uncaught")) console.error(String(d));});
  const timer=setTimeout(()=>done.reject(Error("timeout")),120000);
  try{
    const result=await done.promise;
    if(result.error) throw Error(result.error);
    console.log(JSON.stringify(result));
  }finally{
    clearTimeout(timer);ch.kill();await closed;srv.close();
    for (let tries=0;;tries++) {
      await new Promise(r=>setTimeout(r,350));
      try { fs.rmSync(dir,{recursive:true,force:true}); break; }
      catch(e) { if(tries>=8 || !["EBUSY","EPERM","ENOTEMPTY"].includes(e.code)) throw e; }
    }
  }
}
(async()=>{
  for(const n of process.argv.length>2?process.argv.slice(2).map(Number):[4000,10000,20000]){
    await run(n,false);
    if(n===4000) await run(n,true);
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
