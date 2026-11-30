'use strict';
// 快速分析（只拍錯題）：後端的模式、單元表、弱點門檻，以及前端的自動確認與自動出挑戰
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {JSDOM,VirtualConsole}=require('jsdom');
const {build}=require('../tools/build');
const {createGasEnv}=require('./fake-gas');
const page=require('./fixtures/diag-page.json');
const check=require('./fixtures/diag-check.json');
const code='TEST-0000',clone=x=>JSON.parse(JSON.stringify(x));
const response=x=>({code:200,body:{stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify(x)}]}});
const UNITS=[{no:'1',title:'一萬以內的數'},{no:'2',title:'四位數的加減'}];

function backend(ai){
  const prompts=[],schemas=[];
  const env=createGasEnv({ai(request){
    const payload=JSON.parse(request.payload),prompt=payload.messages[0].content.filter(x=>x.type==='text').map(x=>x.text).join('');
    prompts.push(prompt);schemas.push(payload.output_config?.format?.schema||null);
    return ai(prompt,payload);
  }});
  env.run('setup');env.doPost({code,action:'playerList'});
  const issued=env.run('adminParent',{action:'adminIssueSetupCode',family:code});
  const session=env.doPost({code,action:'parentSetPin',setupCode:issued.setupCode,pin:'1234'}).session;
  env.props.setProperty('DIAG_SHEET_ID','fake-sheet');env.run('setupDiag');
  const post=(action,extra={})=>env.doPost({code,session,action,playerId:'p1',...extra});
  post('diag_consent',{agree:true});
  return {env,post,prompts,schemas,session};
}
const input={subject:'math',grade:3,term:1,examDate:'2026-11-01',codes:['N-1-1'],pages:[{n:1,b64:'ZmFrZQ=='}]};
// 兩題錯題，分屬不同單元、不同型態：完整模式湊不到 2 題一組，快速模式 1 題也算弱點
function twoWrong(withUnit){
  const p=clone(page);p.items=p.items.slice(0,2);
  p.items[0]={...p.items[0],q_no:'一-1',type:'addition',code:'N-1-1',...(withUnit?{unit:'2'}:{})};
  p.items[1]={...p.items[1],q_no:'二-3',type:'reading',code:'unclassified',...(withUnit?{unit:'9'}:{})};
  return p;
}

test('quick backend: mode, units and publisher are validated, stored and sent to the model',()=>{
  const s=backend(prompt=>response(twoWrong(prompt.includes('"units"'))));
  for(const bad of [{mode:'x'},{units:'no'},{units:[{no:1,title:''}]},{units:[{no:'<b>',title:'a'}]},{unitWord:'章'},{publisher:'很長很長很長很長很長的版本'},{units:Array.from({length:41},(_,i)=>({no:i+1,title:'a'}))}])
    assert.equal(s.post('diag_analyzeExam',{...clone(input),...bad}).code,'bad_request',JSON.stringify(bad));
  const r=s.post('diag_analyzeExam',{...clone(input),mode:'wrong',publisher:'南一',units:UNITS,unitWord:'單元'});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.match(s.prompts[0],/只拍了「答錯的題目」/);assert.match(s.prompts[0],/units 是這學期課本/);assert.match(s.prompts[0],/四位數的加減/);
  assert.ok(s.schemas[0].properties.items.items.required.includes('unit'));
  const exam=clone(s.env.run('diagObjects','exams'))[0];assert.equal(exam.mode,'wrong');assert.equal(exam.publisher,'南一');
  // 表內的單元換成可讀的名稱；表外的編號不硬對
  assert.deepEqual(r.items.map(x=>x.unit),['第 2 單元 四位數的加減','']);
  assert.deepEqual(s.post('diag_examItems',{examId:r.examId}).items.map(x=>x.unit),['第 2 單元 四位數的加減','']);
});

test('quick backend: full mode keeps the old prompt, schema and 2-question weak threshold',()=>{
  const s=backend(()=>response(twoWrong(false)));
  const r=s.post('diag_analyzeExam',clone(input));assert.equal(r.ok,true,JSON.stringify(r));
  assert.doesNotMatch(s.prompts[0],/只拍了/);assert.equal(s.schemas[0].properties.items.items.required.includes('unit'),false);
  assert.equal(clone(s.env.run('diagObjects','exams'))[0].mode,'');
  const c=s.post('diag_confirmExam',{examId:r.examId,items:[]});assert.equal(c.ok,true);assert.equal(c.weak.length,0);assert.deepEqual(c.units,[]);
});

test('quick backend: one wrong question is enough for a weak point and unit counts are returned',()=>{
  const s=backend(prompt=>response(twoWrong(prompt.includes('"units"'))));
  const r=s.post('diag_analyzeExam',{...clone(input),mode:'wrong',units:UNITS});
  const c=s.post('diag_confirmExam',{examId:r.examId,items:[]});assert.equal(c.ok,true,JSON.stringify(c));
  assert.equal(c.weak.length,2);assert.ok(c.weak.every(w=>w.n===1));
  assert.deepEqual(c.units,[{unit:'第 2 單元 四位數的加減',n:1}]);
  // 課綱編碼優先於單元；沒有編碼的題目才用型態
  assert.deepEqual(c.weak.map(w=>w.key).sort(),['code:N-1-1','type:reading']);
});

test('quick backend: lessons use their own word and non-numeric numbers keep the title only',()=>{
  const s=backend(()=>{const p=twoWrong(true);p.items[0].unit='A3';p.items[1].unit='5';return response(p)});
  const r=s.post('diag_analyzeExam',{...clone(input),subject:'zh',codes:[],mode:'wrong',unitWord:'課',units:[{no:'A3',title:'首冊第 3 課 河馬和河狸'},{no:'5',title:'比一比'}]});
  assert.deepEqual(r.items.map(x=>x.unit),['首冊第 3 課 河馬和河狸','第 5 課 比一比']);
  const c=s.post('diag_confirmExam',{examId:r.examId,items:[]});
  // 國語沒有課綱編碼：用「課」當弱點分組
  assert.ok(c.weak.some(w=>w.key==='unit:第 5 課 比一比'&&w.label==='第 5 課 比一比'));
});

test('quick backend: subjects without a curriculum whitelist can still get a verified challenge',()=>{
  const s=backend(prompt=>{
    if(prompt.startsWith('DIAG_PAGE')){const p=twoWrong(true);p.items.forEach(x=>{x.unit='5';x.code='unclassified';x.type='reading'});return response(p)}
    if(prompt.startsWith('DIAG_VERIFY')){const list=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));return response(list.map(x=>({i:x.i,answer:'甲',code:''})))}
    const data=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)),key=data.weak[0].key,q=(id,pairId,variant)=>({id,weakKey:key,pairId,variant,targetCode:'',q:'題目 '+id,o:['甲','乙','丙'],a:'甲'});
    return response([q('a1',key+'#1','A'),q('b1',key+'#1','B'),q('a2',key+'#2','A'),q('b2',key+'#2','B'),q('r',key+'#r','R')]);
  });
  const r=s.post('diag_analyzeExam',{...clone(input),subject:'zh',codes:[],mode:'wrong',unitWord:'課',units:[{no:'5',title:'比一比'}]});
  assert.equal(s.post('diag_confirmExam',{examId:r.examId,items:[]}).ok,true);
  const made=s.post('diag_makeCheck',{examId:r.examId,whitelist:[],words:[]});
  assert.equal(made.ok,true,JSON.stringify(made));assert.equal(made.items.length,5);assert.deepEqual(made.pending,[]);
});

test('pickWeak: default threshold unchanged, unit groups rank between code and type',()=>{
  const env=createGasEnv({ai(){}});
  const rows=[{qNo:'1',verdict:'ng',unit:'第 2 單元 甲',type:'t1'},{qNo:'2',verdict:'ng',unit:'第 2 單元 甲',type:'t1'}];
  assert.equal(clone(env.run('pickWeak',rows))[0].key,'unit:第 2 單元 甲');
  assert.equal(clone(env.run('pickWeak',rows.slice(0,1))).length,0);
  assert.equal(clone(env.run('pickWeak',rows.slice(0,1),1)).length,1);
  assert.equal(clone(env.run('pickWeak',rows.map(x=>({...x,code:'N-1-1'}))))[0].key,'code:N-1-1');
});

// ---- 前端 ----
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fq-quick-'));
build({outDir:dir});
const html=fs.readFileSync(path.join(dir,'index.html'),'utf8');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const settle=async()=>{for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r))};
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,5))}assert.ok(fn(),'timed out')}
async function open(t,{flag=false,books=null}={}){
  const s=backend(prompt=>{
    if(prompt.startsWith('DIAG_PAGE')){const p=twoWrong(prompt.includes('"units"'));if(flag)p.items[0].needs_review=true;return response(p)}
    if(prompt.startsWith('DIAG_VERIFY')){const list=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));return response(list.map(x=>({i:x.i,answer:'5',code:'N-1-1'})))}
    return response(clone(check));
  });
  const errors=[],requests=[],urls=[],vc=new VirtualConsole();
  vc.on('jsdomError',e=>{if(!e.message.includes('navigation'))errors.push(e)});
  const dom=new JSDOM(html,{url:'https://quiz.invalid/#parent',runScripts:'dangerously',virtualConsole:vc,beforeParse(w){
    w.scrollTo=()=>{};w.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
    w.speechSynthesis={cancel(){},getVoices(){return []},speak(){},addEventListener(){}};
    w.URL.createObjectURL=()=>'blob:fake';w.URL.revokeObjectURL=()=>{};
    w.Image=function(){const img=w.document.createElement('img');Object.defineProperty(img,'naturalWidth',{get:()=>1200});Object.defineProperty(img,'naturalHeight',{get:()=>900});Object.defineProperty(img,'src',{set(v){img.setAttribute('src',v);setImmediate(()=>img.onload&&img.onload())},get(){return img.getAttribute('src')}});return img};
    w.HTMLCanvasElement.prototype.getContext=function(){return {drawImage(){},globalAlpha:1,fillStyle:'',fillRect(){}}};
    w.HTMLCanvasElement.prototype.toBlob=function(cb,type){cb(new w.Blob([new Uint8Array([255,216,255,217])],{type}))};
  }});
  const w=dom.window;t.after(()=>{w.close();assert.deepEqual(errors,[])});await settle();
  w.fetch=async(url,options={})=>{
    url=String(url);urls.push(url);
    if(url.startsWith('data/curriculum/'))return {json:async()=>JSON.parse(fs.readFileSync(path.join(__dirname,'..',url),'utf8'))};
    if(url.startsWith('data/units/')){if(!books)return {ok:false,json:async()=>{throw Error('missing')}};return {ok:true,json:async()=>books}}
    assert.equal(url,'mock://gas');const req=JSON.parse(options.body);requests.push(req);return {json:async()=>s.env.doPost(req)};
  };
  w.parentSession=s.session;w.eval('PARENT_SESSION=parentSession');
  w.document.querySelectorAll('script').forEach(x=>x.remove());
  await w.parentMain('exam');
  const q=sel=>w.document.querySelector(sel);
  async function add(n=1){const el=q('#ex-files');Object.defineProperty(el,'files',{configurable:true,value:Array.from({length:n},(_,i)=>new w.File(['x'],'p'+i+'.jpg',{type:'image/jpeg'}))});await el.onchange({target:el})}
  function change(sel,value){const el=q(sel);el.value=value;el.dispatchEvent(new w.Event('input',{bubbles:true}))}
  return {...s,w,q,add,change,requests,urls};
}

test('quick UI: default mode hides term and date, one privacy check, remembers grade and publisher',async t=>{
  const a=await open(t),{q,w}=a;
  assert.equal(q('[name=ex-mode]:checked').value,'wrong');
  assert.equal(q('#ex-term').closest('label').hidden,true);assert.equal(q('#ex-date').closest('label').hidden,true);
  assert.match(q('#ex-tip').textContent,/題組.+整個題組/);assert.equal(q('#ex-upload').textContent,'拍錯題');
  await a.add(1);a.change('#ex-grade','3');a.change('#ex-pub','南一');assert.match(q('.quota').textContent,/出挑戰另扣 1 次/);
  q('#ex-next').click();
  assert.equal(w.document.querySelectorAll('#ex-checks input').length,1);assert.equal(q('#ex-send').disabled,true);
  assert.deepEqual(JSON.parse(w.localStorage.getItem('diag-set:TEST-0000:p1')),{grade:3,pub:{math:'南一'}});
  // 切到完整模式：四個勾選、學期與日期出現
  await w.parentMain('exam');q('[name=ex-mode][value=full]').click();
  assert.equal(q('#ex-term').closest('label').hidden,false);assert.equal(q('#ex-grade').value,'3');assert.equal(q('#ex-pub').value,'南一');
  await a.add(1);q('#ex-next').click();assert.equal(w.document.querySelectorAll('#ex-checks input').length,4);
});

test('quick UI: confident items are saved without a review screen and the challenge is made automatically',async t=>{
  const books=[{subject:'math',publisher:'南一',grade:3,word:'單元',units:UNITS}];
  const a=await open(t,{books}),{q,w}=a;
  await a.add(1);a.change('#ex-grade','3');a.change('#ex-pub','南一');q('#ex-next').click();
  const box=q('#ex-checks input');box.checked=true;box.dispatchEvent(new w.Event('change'));q('#ex-send').click();
  await until(()=>a.requests.some(r=>r.action==='diag_makeCheck')&&!!q('[data-check-item]'));
  const sent=a.requests.find(r=>r.action==='diag_analyzeExam');
  assert.equal(sent.mode,'wrong');assert.equal(sent.publisher,'南一');assert.deepEqual(sent.units,UNITS);assert.equal(sent.unitWord,'單元');
  assert.ok(a.urls.includes('data/units/115-1.json'));
  assert.deepEqual(a.requests.find(r=>r.action==='diag_confirmExam').items,[]);
  assert.equal(a.requests.filter(r=>r.action==='diag_makeCheck').length,1);
  assert.equal(w.eval('exJob'),null);
  assert.match(q('[data-ex-summary]').textContent,/共錯 2 題/);assert.match(q('[data-ex-summary]').textContent,/第 2 單元 四位數的加減（1 題）/);
});

test('quick UI: unclear items go to the review screen first; missing unit table still analyses',async t=>{
  const a=await open(t,{flag:true}),{q,w}=a;
  await a.add(1);a.change('#ex-grade','3');a.change('#ex-pub','翰林');q('#ex-next').click();
  const box=q('#ex-checks input');box.checked=true;box.dispatchEvent(new w.Event('change'));q('#ex-send').click();
  await until(()=>!!q('#ex-save'));
  const sent=a.requests.find(r=>r.action==='diag_analyzeExam');assert.equal(sent.units,undefined);
  assert.equal(a.requests.some(r=>r.action==='diag_confirmExam'),false);
  assert.equal(w.document.querySelectorAll('.qli.flag').length,1);
  q('#ex-save').click();await until(()=>a.requests.some(r=>r.action==='diag_makeCheck'));
});

test('unit table: every book has unique numbers and is found by subject, publisher and grade',()=>{
  const file=path.join(__dirname,'../data/units/115-1.json');
  if(!fs.existsSync(file))return;
  const books=JSON.parse(fs.readFileSync(file,'utf8')),seen=new Set();
  assert.ok(books.length>=40);
  for(const b of books){
    const key=[b.subject,b.publisher,b.grade].join('|');assert.equal(seen.has(key),false,key);seen.add(key);
    assert.ok(['zh','math','sci','soc','life'].includes(b.subject));assert.ok(['康軒','翰林','南一'].includes(b.publisher));
    assert.ok(['單元','課','主題'].includes(b.word));assert.ok(b.units.length>=3&&b.units.length<=40,key);
    assert.equal(new Set(b.units.map(u=>u.no)).size,b.units.length,key);
    for(const u of b.units){assert.match(u.no,/^[0-9A-Za-z]{1,4}$/,key);assert.ok(u.title.length>=1&&u.title.length<=40,key+u.title)}
    assert.ok(b.sources.length>=1,key);
  }
});
