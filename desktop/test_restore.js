const vm = require("node:vm");
const assert = require("node:assert/strict");
const source = require("node:fs").readFileSync(__dirname + "/ui/desk.js", "utf8");
async function run(reply, demo = false) {
  const calls = [];
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id,{ id, value:"", append(){}, replaceChildren(){} });
    return nodes.get(id);
  }
  const doc = { getElementById: element, createElement: () => ({append(){}}),
    querySelectorAll: () => ["welcome","groups","busy","waiting"].map(element) };
  const ctx = {document:doc, window:{DESK_OFFLINE:demo, __TAURI__:{core:{
    async invoke(_, {action,ids}) {
      calls.push([action, ids?.join(",")]);
      if (action === "restore") return reply;
      return {};
    }
  }}}};
  vm.runInNewContext(source,ctx);
  await new Promise(resolve=>setImmediate(resolve));
  return {calls,element};
}
(async()=>{
  const groups = [{id:"1",name:"A"},{id:"2",name:"B"}];
  let resolveRestore;
  const delayed = await run(new Promise(resolve => { resolveRestore = resolve; }));
  await delayed.element("skip").onclick();
  resolveRestore({saved:["1"],groups});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delayed.calls.map(([action]) => action), ["restore", "cancel"]);
  assert.equal(delayed.element("welcome").hidden, false);
  const ok = await run({saved:["2","1"],groups});
  assert.deepEqual(ok.calls,[["restore",undefined],["enter","2,1"]]);
  for (const saved of [[],["1","3"]]){
    const select = await run({groups,saved});
    assert.equal(select.element("groups").hidden,false);
    assert.equal(select.calls.length,1);
  }
  for(const reply of [{closed:true},{waiting:true}]){
    const login = await run(reply);
    assert.equal(login.element("welcome").hidden,false);
    assert(!login.calls.some(c=>c[0]==="enter"));
  }
  assert.equal((await run(null,true)).calls[0][0],"demo");
  console.log("OK: restored, first selection, changed membership, signed out, expired, offline");
})().catch(e=>{console.error(e);process.exitCode=1});
