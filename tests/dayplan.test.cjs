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
  await page?.close();
  assert.deepEqual(errors, []);
});
async function open(seedCaches = false) {
  page = await browser.newPage({viewport: {width: 390, height: 844}});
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
  await page.fill('#cName','实验');
  await page.fill('#cWeeks','1');
  await page.locator('#cPeriods button').first().click();
  await page.click('#btnAddClass');
  const days = () => page.evaluate(() => __dp.state.days);
  assert.ok((await days())['2026-09-07'].some(b => b.name==='实验'));
  await page.click('#wkList [data-del]');
  delete original['2026-09-07'];
  assert.deepEqual(await days(), original);
  await page.reload();
  assert.deepEqual(await days(), original);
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
  await page.click('#nowbar');
  assert.equal((await history())[0].min, 30);
  await page.click('#nowbar');
  assert.deepEqual(await history(), []);
  await page.clock.fastForward('25:00');
  assert.equal(await page.getAttribute('#nowbar','data-curid'), '');
  await page.click('#nowbar');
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
