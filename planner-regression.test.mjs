// Run from the repository root: node --test planner-regression.test.mjs
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';

const html = readFileSync(new URL('./index.html', import.meta.url),'utf8');
const script = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
const between = (a,b) => {
  const i=script.indexOf(a), j=script.indexOf(b,i+1);
  assert.ok(i>=0 && j>i,`Missing source boundary: ${a} -> ${b}`);
  return script.slice(i,j);
};
const plain=x=>JSON.parse(JSON.stringify(x));
test('page script compiles and all three home sync fields are present',()=>{
  assert.doesNotThrow(()=>new Function(script));
  for(const k of ['State','Upload','Check']) assert.ok(html.includes(`id="cloudMini${k}"`));
});
function planner(rests, segs, now=710, live=null) {
  const d={rests,segs,cur:live,started:640,pausedSid:null,queue:[{sid:'sma',plan:165,done:false}]};
  const ctx=createContext({d,now,DAY:1440,st:{start:510,end:1280,days:{fixture:d}}, SUBJECTS:[{id:'sma'}]});
  runInContext(`const day=()=>d,today=()=> 'fixture',nowMin=()=>now;
    const clip=(a,b,l,r)=>Math.max(0,Math.min(b,r)-Math.max(a,l));`,ctx);
  runInContext(between('function restUnion','// ===== 操作'),ctx);
  runInContext(between('function dayStats','const addD'),ctx);
  return expr=>runInContext(expr,ctx);
}
test('one overlapping rest union drives timer, daily stats, and CSV segments',()=>{
  const rests=[{id:'r2',name:'午休',a:690,b:720},{id:'r1',name:'午饭',a:660,b:705}];
  const query=planner(rests,[{sid:'sma',a:640,b:710}]);
  assert.equal(query('calc().spent.sma'),20);
  assert.equal(query('dayStats("fixture").m.sma'),20);
  assert.deepEqual(plain(query('daySegs("fixture")')),[{sid:'sma',a:640,b:660}]);
  assert.equal(query('calc().dayBase'),710);
  assert.equal(query('calc().projStart.sma'),720);
  assert.deepEqual(plain(query('calc().rests.map(r=>r.id)')),['r1','r2']);
  assert.deepEqual(rests,[{id:'r2',name:'午休',a:690,b:720},{id:'r1',name:'午饭',a:660,b:705}]);
});
test('live timer stays paused across chained overlaps and touch; original label retained',()=>{
  const query=planner([{a:660,b:705,name:'午饭'},{a:690,b:720,name:'午休'},{a:720,b:735,name:'休息'},{a:670,b:680,name:'短休'}],[],695,{sid:'sma',since:640});
  assert.equal(query('calc().spent.sma'),20);
  assert.equal(query('calc().inRest.b'),735);
  assert.equal(query('calc().inRest.name'),'午饭');
  assert.equal(query('dayStats("fixture").total'),20);
});
test('ordinary non-overlapping lunch, nap, and dinner keep the original budget',()=>{
  const query=planner([{a:660,b:705,name:'午饭'},{a:720,b:750,name:'午睡'},{a:1020,b:1080,name:'晚饭'}],[{sid:'sma',a:640,b:710}]);
  assert.equal(query('calc().dayBase'),635);
  assert.equal(query('calc().spent.sma'),25);
  assert.equal(query('dayStats("fixture").total'),25);
});
test('unchanged checks advance only the check time; cloud uploads and offline stay distinct',async()=>{
  const fields=Object.fromEntries(['#cloudStatus','#cloudMiniState','#cloudMiniUpload','#cloudMiniCheck'].map(k=>[k,{textContent:''}]));
  const response={version:1,updated_at:'2026-12-03T01:00:00Z',data:{mock:true}};
  let now=Date.parse('2026-12-03T01:10:00Z');
  class TestDate extends Date {constructor(...args){super(...(args.length?args:[now]));}static now(){return now}}
  const navigator={onLine:true};
  let calls=0, fail=false;
  const context=createContext({console,Date:TestDate,Intl,navigator,$:id=>fields[id],
    document:{hidden:false,querySelector:()=>null}, setTimeout, clearTimeout,
    cApi:async (path,method)=>{calls++;if(fail)throw new Error('network');return method==='PUT'?{content:{sha:'after'}}:{type:'file',encoding:'base64',sha:'remote',content:JSON.stringify(response)};}
  });
  runInContext(`let cEpoch=0,cToken='mock',cVerified=true,cRetry=0,cNextRetry=0,cBusy=false,cConflict=null;
  const CLOUD_PATH='/fake',cValid=x=>x?.mock===true,cDecode=x=>x,cEncode=x=>x,cVerify=async()=>{};`,context);
  runInContext(between('let cCloudUpdated','function cSnap')+between('async function cRead','function cSchedule'),context);
  const run=x=>runInContext(x,context);
  await run('cRead()'); run('cSynced()');
  const uploaded=fields['#cloudMiniUpload'].textContent, checked=fields['#cloudMiniCheck'].textContent;
  now+=15000;
  await run('cRead()');run('cSynced()');
  assert.equal(fields['#cloudMiniUpload'].textContent,uploaded);
  assert.notEqual(fields['#cloudMiniCheck'].textContent,checked);
  assert.equal(fields['#cloudMiniState'].textContent,'与云端一致');
  response.updated_at='2026-12-03T01:05:00Z'; response.version++;
  now+=15000;
  await run('cRead()');
  assert.notEqual(fields['#cloudMiniUpload'].textContent,uploaded);
  const lastChecked=fields['#cloudMiniCheck'].textContent;
  now+=15000;
  await run('cRead("older-commit")');
  assert.equal(fields['#cloudMiniCheck'].textContent,lastChecked);
  await run('cWrite({version:2,sha:"remote"},{mock:true},"fixture write")');
  assert.equal(fields['#cloudMiniCheck'].textContent,lastChecked);
  assert.equal(run('cCloudUpdated'),now);
  fail=true;
  await run('cSync()');
  assert.match(fields['#cloudMiniState'].textContent,/network · 本地保存/);
  assert.equal(fields['#cloudMiniCheck'].textContent,lastChecked);
  navigator.onLine=false;
  const before=calls;
  await run('cSync()');
  assert.equal(calls,before);
  assert.equal(fields['#cloudMiniState'].textContent,'离线 · 本地保存');
  assert.equal(fields['#cloudMiniCheck'].textContent,lastChecked);
  run('cResetCloudTimes()');
  assert.match(fields['#cloudMiniCheck'].textContent,/—$/);
  assert.match(fields['#cloudMiniUpload'].textContent,/—$/);
});
