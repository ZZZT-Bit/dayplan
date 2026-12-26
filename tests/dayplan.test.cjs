const {test, before, after, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {createServer} = require('node:http');
const {readFile} = require('node:fs/promises');
const {join} = require('node:path');
const {chromium} = require('playwright-core');

const files = {
  'index.html': 'text/html; charset=utf-8',
  'manifest.json': 'application/manifest+json',
  'sw.js': 'application/javascript',
  'icons/maskable-192.png': 'image/png',
  'icons/maskable-512.png': 'image/png'
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/empty') return res.writeHead(200, {'Content-Type':'text/html'}).end('<title>Test</title>');
  const name = path.slice('/dayplan/'.length) || 'index.html';
  if (path.startsWith('/dayplan/') && Object.hasOwn(files, name)) {
    const bytes = await readFile(join(__dirname, '..', name));
    return res.writeHead(200, {'Content-Type': files[name]}).end(bytes);
  }
  res.writeHead(404).end();
});
let browser, url, page, errors;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port + '/dayplan/';
  browser = await chromium.launch({channel: process.env.BROWSER_CHANNEL || 'chrome'});
});
after(async () => {
  server.close();
  await browser?.close();
});
afterEach(async () => {
  await page?.context().close();
  assert.deepEqual(errors, []);
});
async function open(seedCaches = false) {
  const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile:true, hasTouch:true, locale:'zh-CN'});
  page = await context.newPage();
  errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.clock.install({time: new Date(2026, 8, 7, 10, 10)});
  if (seedCaches) {
    await page.goto(url + '../empty');
    await page.evaluate(async () => {
      await caches.open('another-app');
      await caches.open('dayplan-v1');
    });
  }
  await page.goto(url);
  await page.waitForFunction(() => !!window.__dp);
}

test('首次加载后离线重开，保留其他应用的缓存', async () => {
  await open(true);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.oncontrollerchange = resolve);
    }
  });
  const names = await page.evaluate(() => caches.keys());
  assert.ok(names.includes('another-app'));
  assert.ok(!names.includes('dayplan-v1'));
  assert.ok(names.some(n => n.startsWith('dayplan-')));
  await page.context().setOffline(true);
  await page.goto(url + '?offline=1');
  await page.waitForFunction(() => !!window.__dp);
  const assets = await page.evaluate(async () => {
    const manifest = await (await fetch('manifest.json')).json();
    return Promise.all(manifest.icons.map(async icon => (await fetch(icon.src)).headers.get('content-type')));
  });
  assert.ok(assets.every(type => type === 'image/png'));
});

test('没有课的日期保持空白，导出和提醒检查不会生成隐藏安排', async () => {
  await open();
  assert.deepEqual(await page.evaluate(() => Object.keys(__dp.state.days)), []);
  await page.locator('#btnIcsWeek').click();
  assert.deepEqual(await page.evaluate(() => Object.keys(__dp.state.days)), []);
  assert.match(await page.locator('#toast').innerText(), /没有安排/);
  await page.locator('#btnRegen').click();
  assert.ok(await page.locator('#tl .card').count());
});

test('批量导入保留教室号和错误行，课表按周次判断冲突', async () => {
  await open();
  await page.locator('[data-pg="pgWeek"]').click();
  const importLines = async lines => {
    await page.fill('#bulk', lines);
    await page.click('#btnBulk');
  };
  await importLines('周一 08:00-09:40 高数 @教3-201\n周一 第1节 英语 2-4周\n周一 第1节 化学 5-7周\n周二 26:10-27:30 错误');
  const week = await page.evaluate(() => __dp.state.week);
  assert.equal(week[1][0].place, '教3-201');
  assert.equal(week[2].length, 0);
  assert.equal(await page.inputValue('#bulk'), '周二 26:10-27:30 错误');
  await page.locator('#wkList [data-del]').first().click();
  assert.doesNotMatch(await page.innerText('#wkList'), /时间冲突/);
  await importLines('周一 第1节 数学 4-5周');
  assert.equal(await page.getByText('时间冲突', {exact: true}).count(), 3);
  assert.equal(await page.innerText('#hdDay'), '每周课表');
});

test('导入失败、重复导入和更改提前提醒不清空安排', async () => {
  await open();
  await page.click('#btnRegen');
  await page.click('[data-pg="pgWeek"]');
  const days = () => page.evaluate(() => __dp.state.days);
  const initial = await days();
  await page.fill('#bulk', '无效行\n周三 第3-1节 英语');
  await page.click('#btnBulk');
  assert.deepEqual(await days(), initial);
  await page.click('#btnMyTable');
  await page.click('[data-pg="pgToday"]');
  await page.click('#btnRegen');
  const generated = await days();
  await page.click('[data-pg="pgWeek"]');
  await page.click('#btnMyTable');
  assert.deepEqual(await days(), generated);
  await page.click('[data-pg="pgSet"]');
  await page.selectOption('#sLead', '15');
  assert.deepEqual(await days(), generated);
});

test('手动增删一门课只重排上课日期，保留其他日期和过去的记录', async () => {
  await open();
  const original = await page.evaluate(() => {
    for(const ds of ['2026-08-31','2026-09-07','2026-09-08','2026-09-14']){
      __dp.state.days[ds] = [{id:'x',type:'other',name:'活动',s:800,e:850,auto:false}];
    }
    return __dp.state.days;
  });
  await page.click('[data-pg="pgWeek"]');
  await page.tap('#newCourse');
  await page.fill('#cName','实验');
  await page.fill('#cWeeks','1');
  await page.locator('#cPeriods button').first().click();
  await page.click('#btnAddClass');
  const days = () => page.evaluate(() => __dp.state.days);
  assert.ok((await days())['2026-09-07'].some(b => b.name==='实验'));
  await page.click('#wkList [data-del]');
  assert.deepEqual(await days(), original);
  await page.reload();
  assert.deepEqual(await days(), original);
});

test('手机课表改期保留课程 ID、手动安排和自定义时间，保存键在小屏可用',async ()=>{
  await open();
  await page.setViewportSize({width:320,height:568});
  await page.evaluate(()=>{
    __dp.week({1:[{id:'lab',name:'实验',start:'08:00',end:'09:35',weeks:'1'}]});
    __dp.state.days['2026-09-08']=[{id:'m',name:'取快递',type:'other',s:1100,e:1120,auto:false}];
  });
  await page.tap('[data-pg="pgWeek"]');
  await page.tap('.course-edit');
  await page.tap('#courseDays button:nth-child(2)');
  await page.tap('#cPeriods button:nth-child(2)');
  await page.tap('#cManual');
  assert.equal(await page.inputValue('#cStart'),'10:05');
  assert.equal(await page.inputValue('#cEnd'),'11:40');
  await page.fill('#cStart','10:25');
  await page.tap('#cManual');
  await page.tap('#cManual');
  assert.equal(await page.inputValue('#cStart'),'10:25');
  await page.fill('#cWeeks','1-3');
  await page.fill('#cPlace','理科楼 301');
  await page.fill('#cName','物理实验');
  await page.focus('#cPlace');
  await page.setViewportSize({width:320,height:350});
  await page.waitForFunction(()=>{
    const r=document.getElementById('btnAddClass').getBoundingClientRect();
    const field=document.getElementById('cPlace').getBoundingClientRect();
    return r.bottom<=innerHeight && r.top>0 && document.elementFromPoint(r.x+10,r.y+10).id==='btnAddClass'
      && field.bottom<=r.top && field.top>=document.getElementById('sheetTitle').getBoundingClientRect().bottom
      && document.getElementById('sheet').scrollWidth<=innerWidth;
  });
  await page.tap('#btnAddClass');
  await page.waitForFunction(()=>!history.state?.sheet);
  await page.reload();
  const state=await page.evaluate(()=>__dp.state);
  assert.deepEqual(state.week[1],[]);
  assert.deepEqual(state.week[2],[{id:'lab',name:'物理实验',start:'10:25',end:'11:40',weeks:'1-3',place:'理科楼 301'}]);
  assert.ok(!state.days['2026-09-07']?.some(b=>b.id==='class-lab'));
  assert.ok(state.days['2026-09-08'].some(b=>b.id==='m'));
  assert.ok(state.days['2026-09-08'].some(b=>b.id==='class-lab' && b.s===625));
});

test('手机课表改期遇到重复课程或其他页面更新时保留草稿',async ()=>{
  await open();
  await page.evaluate(()=>{
    const c={name:'英语',start:'08:00',end:'09:35'};
    __dp.week({1:[{...c,id:'one'}],2:[{...c,id:'two'}]});
  });
  await page.tap('[data-pg="pgWeek"]');
  await page.tap('.course-edit');
  await page.tap('#courseDays button:nth-child(2)');
  await page.tap('#btnAddClass');
  assert.match(await page.innerText('#toast'),/已在课表/);
  assert.equal(await page.evaluate(()=>__dp.state.week[1].length),1);
  await page.fill('#cName','草稿');
  const other=await secondTab();
  await other.tap('[data-pg="pgWeek"]');
  await other.tap('.course-edit');
  await other.fill('#cName','英语听力');
  await other.tap('#btnAddClass');
  await page.bringToFront();
  await page.tap('#btnAddClass');
  assert.match(await page.innerText('#toast'),/其他页面/);
  assert.equal(await page.inputValue('#cName'),'草稿');
  assert.equal(await page.evaluate(()=>__dp.state.week[1][0].name),'英语听力');
  await other.close();
});

test('时间轴嵌套日程只显示真实空档，点击填入起止并预览冲突',async ()=>{
  await open();
  await page.setViewportSize({width:320,height:568});
  await page.evaluate(()=>{
    __dp.state.days['2026-09-07']=[[650,750],[670,690],[770,790]].map(([s,e],i)=>
      ({id:'p'+i,type:'other',name:'活动'+i,s,e,auto:false}));
    __dp.goto('2026-09-07');
  });
  assert.equal(await page.locator('#tl .gap').count(),1);
  await page.tap('#tl .gap button');
  assert.equal(await page.inputValue('#edStart'),'12:30');
  assert.equal(await page.inputValue('#edEnd'),'12:50');
  assert.equal(await page.innerText('#timeNote'),'');
  await page.tap('#adDur [data-m="30"]');
  assert.match(await page.innerText('#timeNote'),/活动2/);
  await page.tap('#adDur [data-m="15"]');
  assert.equal(await page.innerText('#timeNote'),'');
  await page.tap('#edSave');
  assert.ok(await page.evaluate(()=>__dp.state.days['2026-09-07'].some(b=>b.s===750 && b.e===765)));
});

test('手机临时加课可选择仅这一天，刷新和重排均保留且不加入周课表',async ()=>{
  await open();
  await page.tap('#quickAdd');
  await page.tap('#edType [data-t="class"]');
  assert.equal(await page.inputValue('#adRepeat'),'weekly');
  await page.selectOption('#adRepeat','once');
  await page.fill('#edName','临时讲座');
  await page.fill('#edStart','15:00');
  await page.tap('#edSave');
  await page.waitForFunction(()=>!history.state?.sheet);
  await page.reload();
  await page.tap('#btnRegen');
  assert.match(await page.innerText('#tl .b-class'),/临时讲座/);
  assert.equal(await page.evaluate(()=>__dp.state.week[1].length),0);
});

test('睡前一小时不排学习，18 点后只安排复习', async () => {
  await open();
  const blocks = await page.evaluate(() => {
    __dp.settings({sleep:'21:00', buffer:0, maxStudy:999, dinner:'18:00'});
    return __dp.gen().filter(b => ['deep','light','practice'].includes(b.type));
  });
  assert.ok(blocks.some(b => b.s >= 1080));
  assert.ok(blocks.every(b => b.e <= 1200 && (b.e <= 1080 || b.type === 'light')));
});

test('实时条完成与撤销同步到回顾，空档不会误勾上一段', async () => {
  await open();
  await page.evaluate(() => {
    __dp.state.days['2026-09-07'] = [
      {id:'a', name:'练习', type:'practice', s:600, e:630},
      {id:'b', name:'复习', type:'light', s:660, e:700}
    ];
    __dp.goto('2026-09-07');
  });
  const history = () => page.evaluate(() => __dp.state.history['2026-09-07'] || []);
  await page.tap('#nbJump');
  assert.deepEqual(await history(), []);
  await page.tap('#nbDone');
  assert.equal((await history())[0].min, 30);
  await page.tap('#nbDone');
  assert.deepEqual(await history(), []);
  await page.clock.fastForward('25:00');
  assert.equal(await page.getAttribute('#nowbar','data-curid'), '');
  assert.equal(await page.isVisible('#nbDone'), false);
  await page.tap('#nbJump');
  assert.deepEqual(await history(), []);
});

test('整周日历按选中日期导出，中文、标点和提醒可解析', async () => {
  await open();
  await page.evaluate(() => {
    __dp.week({1:[{id:'m', name:'数学,测试;甲\\乙'+'📆'.repeat(30), place:'A,B',start:'08:00',end:'09:00'}]});
  });
  const download = page.waitForEvent('download');
  await page.click('#btnIcsWeek');
  const text = await readFile(await (await download).path(), 'utf8');
  const unfolded = text.replace(/\r\n /g, '');
  assert.ok(text.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
  assert.ok(unfolded.includes('SUMMARY:数学\\,测试\\;甲\\\\乙'+'📆'.repeat(30)));
  assert.ok(unfolded.includes('LOCATION:A\\,B'));
  assert.match(unfolded, /DTSTAMP:\d{8}T\d{6}Z\r\n/);
  assert.match(unfolded, /DTSTART:20260907T080000/);
  assert.match(unfolded, /TRIGGER:-PT10M/);
  assert.doesNotMatch(unfolded, /DTSTART:20260908/);
  assert.deepEqual(await page.evaluate(() => Object.keys(__dp.state.days)), ['2026-09-07']);
});

test('不同手机宽度下日期、星期和底栏均可见，页面不横向溢出', async () => {
  await open();
  await page.evaluate(()=>__dp.myTable());
  for(const width of [320,360,390,430]){
    await page.setViewportSize({width,height:700});
    for(const tab of ['pgToday','pgTodo','pgWeek','pgSet']){
      await page.tap('[data-pg="'+tab+'"]');
      const geometry = await page.evaluate(()=>{
        const buttons = [...document.querySelectorAll('.page.on :is(#dates, #chips) button, nav button')];
        return {
          width:document.documentElement.scrollWidth,
          count:buttons.length,
          inside:buttons.every(b=>{
            const r=b.getBoundingClientRect();
            return r.left>=0 && r.right<=innerWidth && r.height>=44 && r.bottom<=innerHeight;
          })
        };
      });
      assert.equal(geometry.width,width,tab);
      assert.equal(geometry.count,tab==='pgToday'||tab==='pgWeek'?11:4);
      assert.ok(geometry.inside,tab);
    }
  }
});

test('点击日期可跨周查看和回到今天，未来日期不显示未完成小结', async () => {
  await open();
  await page.tap('#dates button:last-child');
  assert.equal(await page.innerText('#hdDay'),'9月13日');
  await page.tap('#nextDay');
  assert.equal(await page.innerText('#hdDay'),'9月14日');
  await page.tap('#btnRegen');
  assert.equal(await page.innerText('#summaryBox'),'');
  await page.tap('#btnToday');
  assert.equal(await page.innerText('#hdDay'),'今天');
  assert.equal(await page.locator('#dates [aria-current="date"]').getAttribute('aria-pressed'),'true');
});

test('小屏创建手动安排、编辑、撤销误删以及面板返回', async () => {
  await open();
  await page.setViewportSize({width:320,height:568});
  await page.tap('#quickAdd');
  assert.ok(await page.evaluate(()=>document.querySelector('nav').inert));
  await page.tap('#sheetClose');
  await page.waitForFunction(()=>!history.state?.sheet);
  assert.equal(await page.isVisible('#sheet'),false);
  await page.tap('#quickAdd');
  await page.fill('#edName','图书馆复习');
  await page.tap('#edType [data-t="light"]');
  assert.equal(await page.inputValue('#edName'),'图书馆复习');
  await page.tap('#edSave');
  await page.waitForFunction(()=>!history.state?.sheet);
  const item=page.locator('#tl .card').first();
  assert.match(await item.innerText(),/图书馆复习/);
  await item.tap();
  await page.goBack();
  await page.waitForSelector('#sheet',{state:'hidden'});
  await item.tap();
  await page.tap('#edDel');
  assert.equal(await item.count(),0);
  await page.tap('#toast .undo');
  assert.match(await item.innerText(),/图书馆复习/);
  await page.reload();
  assert.equal(await item.count(),1);
});

test('中文输入法选词时不提交待办，主页可以进入完整清单', async () => {
  await open();
  await page.fill('#tdInputHome','复习');
  await page.dispatchEvent('#tdInputHome','keydown',{key:'Enter',isComposing:true});
  assert.equal(await page.locator('#tdHome .td').count(),0);
  await page.press('#tdInputHome','Enter');
  await page.evaluate(()=>{ __dp.addTodo('领书'); __dp.addTodo('借书'); });
  await page.tap('#allTodos');
  assert.equal(await page.locator('#tdList .td').count(),3);
});

test('误删课程后切换星期仍能恢复原来课程和当日安排', async () => {
  await open();
  const saved=await page.evaluate(()=>{
    __dp.week({1:[{id:'a',name:'实验课',start:'08:00',end:'09:00'}]});
    return __dp.state.days;
  });
  await page.tap('[data-pg="pgWeek"]');
  await page.tap('#wkList [data-del]');
  await page.tap('#chips button:last-child');
  await page.tap('#toast .undo');
  assert.deepEqual(await page.evaluate(()=>__dp.state.days),saved);
  assert.equal(await page.evaluate(()=>__dp.state.week[1][0].name),'实验课');
});

test('切换精力可恢复原计划，空闲时长扣除重叠安排', async () => {
  await open();
  const original = await page.evaluate(()=>{
    __dp.state.days['2026-09-07'] = [
      {id:'a',type:'other',name:'活动',s:510,e:600},
      {id:'b',type:'practice',name:'习题',s:570,e:630}
    ];
    __dp.goto('2026-09-07');
    return __dp.state.days;
  });
  assert.equal(await page.textContent('.stat:last-child .v'),'14.5小时');
  await page.tap('[data-en="1"]');
  assert.equal(await page.getAttribute('[data-en="1"]','aria-pressed'),'true');
  await page.tap('#toast .undo');
  assert.equal(await page.getAttribute('[data-en="2"]','aria-pressed'),'true');
  assert.deepEqual(await page.evaluate(()=>__dp.state.days),original);
});

test('修改作息和重新生成保留历史及手动安排，自动学习避开手动时间', async () => {
  await open();
  await page.evaluate(()=>{
    __dp.state.days['2026-09-06']=[{id:'old',type:'other',name:'昨天',s:500,e:560}];
    __dp.state.days['2026-09-07']=[{id:'m',type:'practice',name:'手动练习',s:480,e:550,auto:false}];
    __dp.goto('2026-09-07');
  });
  await page.tap('[data-pg="pgSet"]');
  await page.selectOption('#sMaxStudy','120');
  await page.reload();
  const read = ()=>page.evaluate(()=>__dp.state.days);
  assert.equal((await read())['2026-09-06'][0].name,'昨天');
  assert.equal((await read())['2026-09-07'].length,1);
  await page.tap('#btnRegen');
  const result = (await read())['2026-09-07'];
  assert.equal(result.filter(b=>b.id==='m').length,1);
  assert.ok(result.every(b=>b.id==='m'||b.e<=480||b.s>=550));
  const study = result.filter(b=>['practice','light','deep'].includes(b.type));
  assert.ok(study.reduce((min,b)=>min+b.e-b.s,0)<=120);
});

test('手动事项与新课撞时，两项均保留并提示冲突',async ()=>{
  await open();
  await page.evaluate(()=>{
    __dp.state.days['2026-09-07']=[{id:'manual',name:'开会',type:'other',auto:false,s:600,e:660}];
    __dp.goto('2026-09-07');
  });
  await page.tap('#quickAdd');
  await page.tap('#edType [data-t="class"]');
  await page.fill('#edName','英语');
  await page.fill('#edStart','10:20');
  await page.tap('#edSave');
  await page.reload();
  assert.equal(await page.locator('.row.is-clash').count(),2);
  assert.match(await page.innerText('#alName'),/10 分钟后上课/);
  await page.tap('#alOk');
  await page.tap('#btnRegen');
  assert.equal(await page.locator('#tl .b-class').count(),1);
  assert.equal(await page.locator('#tl .b-other').count(),1);
  assert.equal(await page.locator('.row.is-clash').count(),2);
});

test('待办已提醒后当天改时间再次响，次日不会重复提醒',async ()=>{
  await open();
  await page.evaluate(()=>__dp.addTodo('开会'));
  for(const time of ['10:11','10:12']){
    await page.tap('#tdHome [data-set]');
    await page.fill('#ttTime',time);
    await page.tap('#ttSave');
    await page.clock.fastForward(60000);
    assert.ok(await page.isVisible('#alarm.on'),time);
    await page.tap('#alOk');
  }
  await page.clock.fastForward(86400000);
  assert.equal(await page.isVisible('#alarm.on'),false);
});

test('重复粘贴同一门课只添加一次，不合并不同周次或地点',async ()=>{
  await open();
  await page.tap('[data-pg="pgWeek"]');
  const lines=['周一 第1节 数学 @A 1-2周','周一 第1节 数学 @A 1-2周',
               '周一 第1节 数学 @A 3-4周','周一 第1节 数学 @B 1-2周'];
  for(let i=0;i<2;i++){
    await page.fill('#bulk',lines.join('\n'));
    await page.tap('#btnBulk');
    assert.equal(await page.locator('#wkList [data-del]').count(),3);
  }
});

test('损坏的备份不能覆盖当前数据，正确备份可以恢复',async ()=>{
  await open();
  await page.evaluate(()=>__dp.addTodo('保留我'));
  const saved=await page.evaluate(()=>localStorage.getItem('dayplan.v2'));
  await page.tap('[data-pg="pgSet"]');
  const upload=buffer=>page.setInputFiles('#fileIn',{name:'backup.json',mimeType:'application/json',buffer:Buffer.from(buffer)});
  await upload(JSON.stringify({settings:{},week:{1:'错误'},todos:[]}));
  await page.waitForSelector('#toast.on');
  assert.equal(await page.evaluate(()=>localStorage.getItem('dayplan.v2')),saved);
  await page.evaluate(()=>__dp.addTodo('临时'));
  await upload(saved);
  await page.waitForFunction(()=>__dp.todos().length===1);
  await page.reload();
  assert.equal(await page.innerText('#tdHome .tt'),'保留我');
});

test('存储已满时显示持续提示，写入恢复后提示消失',async ()=>{
  await open();
  await page.evaluate(()=>{
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = ()=>{ throw new DOMException('full','QuotaExceededError'); };
    try{ __dp.addTodo('写入失败'); } finally { Storage.prototype.setItem=write; }
  });
  assert.match(await page.innerText('#storageWarning'),/没有存到设备/);
  await page.evaluate(()=>__dp.addTodo('恢复'));
  assert.equal(await page.innerText('#storageWarning'),'');
  await page.reload();
  assert.equal(await page.locator('#tdHome .td').count(),2);
});

test('手动调整课时后重排不还原旧课，过期的待办时间不能保存', async ()=>{
  await open();
  await page.evaluate(()=>__dp.week({1:[{id:'m',name:'数学',start:'08:00',end:'09:00'}]}));
  await page.tap('#tl .b-class');
  await page.fill('#edStart','14:00');
  await page.fill('#edEnd','15:30');
  await page.tap('#edSave');
  await page.tap('#btnRegen');
  await page.reload();
  const classes = await page.evaluate(()=>__dp.state.days['2026-09-07'].filter(b=>b.type==='class'));
  assert.equal(classes.length,1);
  assert.equal(classes[0].s,840);
  await page.evaluate(()=>__dp.addTodo('交作业'));
  await page.tap('#tdHome [data-set]');
  await page.fill('#ttTime','09:00');
  await page.tap('#ttSave');
  assert.match(await page.innerText('#toast'),/时间已过/);
  await page.fill('#ttDate','2026-09-08');
  await page.tap('#ttSave');
  assert.equal(await page.evaluate(()=>__dp.todos()[0].remindOn),'2026-09-08');
});

test('无法解析的旧存档可原样导出，不会被启动流程或添加待办覆盖',async ()=>{
  await open();
  const broken = '{"settings": {"wake":"07:00"';
  await page.evaluate(raw=>localStorage.setItem('dayplan.v2',raw),broken);
  await page.reload();
  await page.evaluate(()=>__dp.addTodo('临时记录'));
  assert.match(await page.innerText('#storageWarning'),/已暂停保存/);
  assert.equal(await page.evaluate(()=>localStorage.getItem('dayplan.v2')),broken);
  await page.tap('[data-pg="pgSet"]');
  const download = page.waitForEvent('download');
  await page.tap('#btnExport');
  assert.equal(await readFile(await (await download).path(),'utf8'),broken);
});

test('五分钟到点不替用户完成整段学习，确认后才写入回顾',async ()=>{
  await open();
  await page.evaluate(()=>{
    __dp.state.days['2026-09-07']=[{id:'study',type:'deep',name:'高数',s:600,e:690}];
    __dp.goto('2026-09-07');
  });
  await page.tap('#btnKick');
  await page.clock.fastForward(301000);
  assert.deepEqual(await page.evaluate(()=>__dp.state.history),{});
  assert.equal(await page.innerText('#kNum'),'0:00');
  await page.tap('#kDone');
  assert.equal(await page.evaluate(()=>__dp.state.history['2026-09-07'][0].min),90);
  await page.reload();
  assert.equal(await page.locator('#tl .chk.done').count(),1);
});

test('五分钟启动可完成待办，提前停止不勾选',async ()=>{
  await open();
  await page.evaluate(()=>__dp.addTodo('交作业'));
  await page.tap('#btnKick');
  await page.tap('#kStop');
  assert.equal(await page.evaluate(()=>__dp.todos()[0].done),false);
  await page.tap('#btnKick');
  await page.tap('#kDone');
  await page.reload();
  assert.equal(await page.evaluate(()=>__dp.todos()[0].done),true);
});

test('跨午夜计时仍记录在开始日，课表跟随新星期',async ()=>{
  await open();
  await page.clock.fastForward('13:48:00');
  await page.evaluate(()=>{
    __dp.state.days['2026-09-07']=[{id:'late',type:'light',name:'晚间复习',s:1410,e:1440}];
    __dp.goto('2026-09-07');
  });
  await page.tap('#btnKick');
  await page.clock.fastForward(180000);
  await page.tap('#kDone');
  assert.deepEqual(await page.evaluate(()=>__dp.state.done),{'2026-09-07':['late']});
  await page.tap('[data-pg="pgWeek"]');
  assert.match(await page.getAttribute('#chips .on','aria-label'),/周二/);
});

test('稍后提醒期间勾选待办，不再响第二次',async ()=>{
  await open();
  await page.evaluate(()=>__dp.addTodo('寄信'));
  await page.tap('#tdHome [data-set]');
  await page.fill('#ttTime','10:11');
  await page.tap('#ttSave');
  await page.clock.fastForward(61000);
  await page.tap('#alSnooze');
  await page.tap('#tdHome [data-tg]');
  await page.clock.fastForward(301000);
  assert.equal(await page.isVisible('#alarm.on'),false);
});

test('计时期间的到点提醒可直接关闭，计时不受影响',async ()=>{
  await open();
  await page.evaluate(()=>{
    __dp.addTodo('还书');
    __dp.todos()[0].atMin=611;
  });
  await page.tap('#btnKick');
  await page.clock.fastForward(61000);
  assert.ok(await page.evaluate(()=>{const r=document.getElementById('alOk').getBoundingClientRect();
    return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.id==='alOk';}));
  await page.tap('#alOk');
  assert.ok(await page.isVisible('#kickmask.on'));
  await page.tap('#kStop');
});

async function secondTab(){
  const other = await page.context().newPage();
  other.setDefaultTimeout(5000);
  other.on('pageerror',e=>errors.push(e.message));
  await other.goto(url);
  return other;
}

test('同一浏览器两个页面交替添加待办，刷新后两条都存在',async ()=>{
  await open();
  const other=await secondTab();
  await page.evaluate(()=>__dp.addTodo('第一条'));
  await other.evaluate(()=>__dp.addTodo('第二条'));
  await page.reload();
  assert.deepEqual(await page.evaluate(()=>__dp.todos().map(t=>t.text)),['第二条','第一条']);
  await other.close();
});

test('另一个页面改动日程时保留草稿，旧编辑不能覆盖新内容',async ()=>{
  await open();
  await page.tap('#btnRegen');
  const other=await secondTab();
  await page.bringToFront();
  await page.locator('#tl .card').first().tap();
  await page.fill('#edName','草稿');
  await other.bringToFront();
  await other.locator('#tl .card').first().tap();
  await other.fill('#edName','新名称');
  await other.tap('#edSave');
  await other.waitForFunction(()=>!history.state?.sheet);
  await page.bringToFront();
  await page.tap('#edSave');
  assert.ok(await page.isVisible('#sheet.on'));
  assert.equal(await page.inputValue('#edName'),'草稿');
  assert.match(await page.innerText('#toast'),/其他页面/);
  await page.tap('#sheetClose');
  assert.equal(await page.locator('#tl .nm').first().innerText(),'新名称');
  await other.close();
});

test('跨午夜课程提前提醒只响一次，稍后提醒按剩余时间显示',async ()=>{
  await open();
  await page.evaluate(()=>__dp.week({2:[{
    id:'night',name:'跨时区网课',start:'00:05',end:'00:55'
  }]}));
  await page.clock.fastForward('13:45:00');
  assert.equal(await page.innerText('#alName'),'10 分钟后上课');
  assert.equal(await page.innerText('#alTime'),'00:05');
  assert.equal(await page.evaluate(()=>__dp.state.days['2026-09-08']),undefined);
  await page.tap('#alSnooze');
  await page.clock.fastForward(301000);
  assert.equal(await page.innerText('#alName'),'5 分钟后上课');
  await page.tap('#alSnooze');
  await page.clock.fastForward(300000);
  assert.equal(await page.innerText('#alName'),'跨时区网课');
  await page.tap('#alOk');
  assert.equal(await page.isVisible('#alarm.on'),false);
});

test('编辑期间另一页新增无关待办，原日程仍可保存',async ()=>{
  await open();
  await page.tap('#btnRegen');
  const other=await secondTab();
  await page.bringToFront();
  await page.locator('#tl .card').first().tap();
  await page.fill('#edName','晨间散步');
  await other.bringToFront();
  await other.evaluate(()=>__dp.addTodo('买书'));
  await page.bringToFront();
  await page.waitForFunction(()=>__dp.todos().some(t=>t.text==='买书'));
  await page.tap('#edSave');
  await page.waitForFunction(()=>!history.state?.sheet);
  await page.reload();
  assert.equal(await page.locator('#tl .nm').first().innerText(),'晨间散步');
  assert.equal(await page.innerText('#tdHome .tt'),'买书');
  await other.close();
});
