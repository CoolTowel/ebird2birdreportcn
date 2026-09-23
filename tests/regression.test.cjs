const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = resolve(__dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const csv = '鸟种,数量,地点,观察日期,开始时间,观鸟时长,详细信息\n鸳鸯 (Aix galericulata),X,测试地点,2026年9月7日,11:45,45 分钟,\n';

function background(body = csv, options = {}) {
  let listener;
  const calls = { workerDownloads: 0, pageDownloads: 0, injections: [] };
  const context = vm.createContext({
    URL, performance,
    chrome: {
      runtime: {
        getURL: (path) => `extension://${path}`,
        onMessage: { addListener: (callback) => { listener = callback; } }
      },
      tabs: { get: async (id) => {
        if (options.closedTab) throw new Error('No tab');
        return { id, url: options.tabUrl || 'https://ebird.org/checklist/S123' };
      } },
      scripting: { executeScript: async (injection) => {
        calls.injections.push(injection);
        if (options.injectionFailure) throw new Error('Cannot access contents');
        if (options.emptyInjection) return [{ frameId: 0 }];
        // 独立页面环境执行实际注入函数，防止函数误用后台闭包变量。
        const page = vm.createContext({
          location: new URL(options.pageUrl || options.tabUrl || 'https://ebird.org/checklist/S123'),
          AbortController, setTimeout, clearTimeout,
          fetch: async (url, init) => {
            calls.pageDownloads++;
            assert.equal(url, 'https://ebird.org/checklist/download?subID=S123');
            assert.equal(init.credentials, 'include');
            if (options.networkFailure) throw new Error('测试：网络断开');
            if (options.timeout) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            return new Response(body, {
              status: options.status || 200,
              headers: { 'content-type': options.contentType || 'text/csv' }
            });
          },
          args: injection.args
        });
        return [{ frameId: 0, result: await vm.runInContext(`(${injection.func.toString()})(...args)`, page) }];
      } }
    },
    fetch: async (url) => {
      if (url.startsWith('extension://')) {
        if (options.tableFailure) throw new Error('测试：鸟名表读取失败');
        return new Response(read(url.slice('extension://'.length)));
      }
      calls.workerDownloads++;
      return new Response('<html><title>正在确认你是不是机器人！</title>Anubis</html>', {
        headers: { 'content-type': 'text/html' }
      });
    }
  });
  vm.runInContext(read('js/background.js'), context);
  const request = (message = { type: 'FETCH_EBIRD_CHECKLIST', subID: 'S123', tabId: 42 }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('后台未响应')), 1000);
    const handled = listener(message, {}, (response) => { clearTimeout(timer); resolve(plain(response)); });
    if (!handled) { clearTimeout(timer); resolve(null); }
  });
  return { context, request, calls };
}

test('后台会收到验证页时，使用选中标签页的 MAIN 环境正常下载 CSV', async () => {
  const { request, calls } = background();
  assert.equal((await request()).ok, true);
  assert.equal(calls.workerDownloads, 0);
  assert.equal(calls.pageDownloads, 1);
  assert.equal(calls.injections[0].world, 'MAIN');
  assert.deepEqual(plain(calls.injections[0].target), { tabId: 42, frameIds: [0] });
});

test('关闭、切换、注入期间导航或无返回值的清单页给出明确错误', async () => {
  for (const [options, pattern] of [
    [{ closedTab: true }, /已关闭/],
    [{ tabUrl: 'https://ebird.org/checklist/S999' }, /已离开所选清单/],
    [{ tabUrl: 'https://example.com/checklist/S123' }, /已离开所选清单/],
    [{ pageUrl: 'https://ebird.org/checklist/S999' }, /已离开所选清单/],
    [{ emptyInjection: true }, /未返回下载结果/],
    [{ injectionFailure: true }, /无法在所选清单页执行下载/]
  ]) {
    const { request, calls } = background(csv, options);
    const result = await request();
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
    assert.equal(calls.pageDownloads, 0);
    assert.equal(calls.workerDownloads, 0);
  }
  const result = await background().request({ type: 'FETCH_EBIRD_CHECKLIST', subID: 'S123' });
  assert.match(result.error, /未指定清单标签页/);
});

function sidepanel() {
  const elements = new Map();
  const context = vm.createContext({
    URL, Date, Blob, Uint8Array, btoa, atob,
    setTimeout: (callback) => { callback(); },
    document: { getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, { textContent: '', style: {}, classList: { remove() {}, add() {} }, addEventListener() {} });
      return elements.get(id);
    } },
    chrome: { tabs: { query: async () => [] }, scripting: {} }
  });
  vm.runInContext(read('js/sidepanel.js'), context);
  return { context, elements, evaluate: (source) => vm.runInContext(source, context) };
}

test('简体、繁体和英文 CSV 均可转换，X 与元信息保持正确', async () => {
  for (const header of [
    '鸟种,数量,地点,观察日期,开始时间,观鸟时长,详细信息',
    '鳥種,數量,地點,賞鳥日期,開始時間,持續時間,詳細資訊',
    'Species,Count,Location,Observation Date,Start Time,Duration,Comments'
  ]) {
    const result = await background(csv.replace(csv.split('\n')[0], header)).request();
    assert.equal(result.ok, true);
    assert.equal(result.rowCount, 1);
    assert.equal(result.displayRows[0].zhengCn, '鸳鸯');
    assert.equal(result.displayRows[0].countDisplay, '1 (X)');
    assert.deepEqual(result.meta, { date: '2026年09月07日', startTime: '11:45', duration: '45 分钟', location: '测试地点' });
  }
});

test('BOM、带引号的表头、空白、英文大小写兼容', async () => {
  const result = await background('\uFEFF" species "," Count "\r\n"Mandarin Duck (Aix galericulata)",2\r\n').request();
  assert.equal(result.ok, true);
  assert.equal(result.displayRows[0].zhengCn, '鸳鸯');
});

test('备注中的逗号、转义引号与跨行文本属于同一记录', async () => {
  const body = csv.trimEnd() + '"第一行, \"\"备注\"\"\r\n第二行"\r\n';
  const result = await background(body).request();
  assert.equal(result.ok, true);
  assert.equal(result.rowCount, 1);
});

test('嵌套括号保留完整拉丁名和中文别名，不留下孤立括号', async () => {
  const body = '鸟种,数量\n绿头鸭 (驯养型) (Anas platyrhynchos (Domestic type)),X\n';
  const result = await background(body).request();
  const row = result.displayRows[0];
  assert.equal(row.ebirdChineseClean, '绿头鸭');
  assert.equal(row.ebirdChineseDisplay, '绿头鸭 (驯养型)');
  assert.equal(row.ebirdLatinRaw, 'Anas platyrhynchos (Domestic type)');
  assert.equal(row.ebirdLatinTwo, 'Anas platyrhynchos');
  assert.equal(row.zhengCn, '绿头鸭');
});

test('匹配优先级：拉丁名、中文名、例外表；未知物种保持未匹配', async () => {
  const result = await background('鸟种,数量\n鸳鸯 (Aix galericulata),1\n绿头鸭 (Aix galericulata),2\n鸳鸯 (Unknown species),3\n未知名称 (Botaurus sinensis),4\n未知名称 (Unknown species),5\n').request();
  assert.deepEqual(result.displayRows.map((row) => row.matchType), [1, 3, 2, 5, 4]);
  assert.equal(result.displayRows[1].zhengCn, '鸳鸯');
  assert.ok(result.displayRows[3].zhengCn);
});

test('下载故障与缺失表头分别诊断，后台异步异常始终返回响应', async () => {
  for (const [body, options, pattern] of [
    ['拒绝访问', { status: 403 }, /HTTP 403/],
    ['稍后重试', { status: 429 }, /HTTP 429/],
    ['<!DOCTYPE HTML><HTML>请登录</HTML>', {}, /网页而不是 CSV/],
    ['<form>登录</form>', { contentType: 'text/html' }, /网页而不是 CSV/],
    ['<html><title>正在确认你是不是机器人！</title>Anubis</html>', { contentType: 'text/html' }, /在网站中完成验证/],
    ['鸟种,其他字段\n鸳鸯,1', {}, /缺少表头：数量.*实际读取的表头.*其他字段/],
    ['', {}, /空文件/],
    ['鸟种,数量\n"鸳鸯,1', {}, /引号未闭合/],
    ['鸟种,数量\n鸳鸯,1,多余列', {}, /列数与表头不一致/],
    [csv, { networkFailure: true }, /网络请求失败/],
    [csv, { timeout: true }, /下载超时/],
    [csv, { tableFailure: true }, /鸟名表读取失败/]
  ]) {
    const result = await background(body, options).request();
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
  }
  assert.equal(await background().request({ type: 'UNRELATED' }), null);
});

test('侧边栏传递选中清单的 tabId，即使当前激活的是另一标签页', async () => {
  const { context, evaluate, elements } = sidepanel();
  await new Promise(setImmediate); // 等待自动扫描标签页的完整异步链结束。
  evaluate(`selectedChecklistUrl = 'https://ebird.org/checklist/S123'`);
  context.chrome.tabs.query = async () => [
    { id: 7, active: true, url: 'https://ebird.org/checklist/S999' },
    { id: 42, active: false, url: 'https://ebird.org/checklist/S123' }
  ];
  const messages = [];
  context.chrome.runtime = { sendMessage: async (message) => {
    messages.push(plain(message));
    return { ok: false, error: '测试停止渲染' };
  } };
  await evaluate('run()');
  assert.deepEqual(messages, [{ type: 'FETCH_EBIRD_CHECKLIST', subID: 'S123', tabId: 42 }]);
  assert.equal(elements.get('fetchBtn').disabled, false);
  context.chrome.tabs.query = async () => [];
  await evaluate('run()');
  assert.equal(messages.length, 1);
  assert.match(elements.get('status').textContent, /已关闭或已跳转/);
});

test('人工修订对黄、红、蓝记录都优先；撤销、移除、恢复影响导出', () => {
  const { evaluate } = sidepanel();
  const rows = evaluate(`Array.from({ length: 5 }, (_, i) => ({ matchType: i + 1, zhengCn: i === 3 ? '' : '鸳鸯', countDisplay: '1 (X)' }))`);
  const { context } = sidepanel();
  context.rows = rows;
  vm.runInContext(`globalThis.revs = new Map([[1, { zhengCn: '绿头鸭' }], [2, { zhengCn: '绿头鸭' }], [3, { zhengCn: '绿头鸭' }], [4, { zhengCn: '绿头鸭' }]]); globalThis.excluded = new Set();`, context);
  const run = () => plain(vm.runInContext('buildExportRows(rows, revs, excluded)', context));
  assert.deepEqual(run().map((row) => row.chineseName), ['鸳鸯', '绿头鸭', '绿头鸭', '绿头鸭', '绿头鸭']);
  assert.ok(run().every((row) => row.count === '1'));
  vm.runInContext('revs.delete(3); excluded.add(0)', context);
  assert.equal(run().length, 3);
  vm.runInContext('excluded.delete(0); revs.delete(1)', context);
  assert.equal(run().length, 4);
  assert.equal(run()[1].chineseName, '鸳鸯');
});

test('使用本地 SheetJS 生成并回读真实 BIFF8 XLS，表头和值正确', () => {
  const { context, evaluate } = sidepanel();
  vm.runInContext(read('js/lib/xlsx.full.min.js'), context);
  const result = evaluate(`(() => {
    const rows = buildExportRows([{ matchType: 3, zhengCn: '鸳鸯', countDisplay: '1 (X)' }], new Map([[0, { zhengCn: '绿头鸭' }]]));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['中文名', '数量'], ...rows.map(r => [r.chineseName, r.count])]), '匹配结果');
    const data = XLSX.write(wb, { bookType: 'biff8', type: 'array' });
    const roundTrip = XLSX.read(data, { type: 'array' });
    return XLSX.utils.sheet_to_json(roundTrip.Sheets['匹配结果'], { header: 1 });
  })()`);
  assert.deepEqual(plain(result), [['中文名', '数量'], ['绿头鸭', '1']]);
  assert.equal(evaluate(`buildFileName({ date: '2026年09月07日', startTime: '11:45', location: '测试地点' })`), '2026年09月07日_11时45分_测试地点.xls');
});

test('日期时间校验、英文与中文 AM/PM、跨日上传时间', async () => {
  const { context, evaluate } = sidepanel();
  assert.equal(evaluate(`parseChecklistDate('2026年02月30日')`), null);
  assert.equal(evaluate(`parseChecklistStartTime('25:70')`), null);
  assert.equal(evaluate(`parseChecklistStartTime('13:00 PM')`), null);
  assert.equal(evaluate(`parseChecklistStartTime('12:00 AM').text`), '00:00');
  assert.equal(evaluate(`parseChecklistStartTime('下午 1:30').text`), '13:30');
  assert.deepEqual(plain(evaluate(`parseDuration('2 hour(s), 30 minute(s)')`)), { hours: 2, minutes: 30 });
  await Promise.resolve(); // 等待侧边栏初始化完成后注入清单。
  vm.runInContext(read('js/lib/xlsx.full.min.js'), context);
  evaluate(`currentDisplayRows = [{ matchType: 1, zhengCn: '鸳鸯', countDisplay: '1' }]`);
  context.chrome.tabs.query = async () => [{ id: 1, url: 'https://www.birdreport.cn/member/index.html' }];
  const calls = [];
  context.chrome.scripting.executeScript = async (args) => { calls.push(args); return [{ result: true }]; };
  await evaluate(`fillTimeAndUpload({ date: '2026年12月31日', startTime: '23:45', duration: '30 分钟' })`);
  assert.deepEqual(plain(calls[0].args), ['2026-12-31 23:45', '2027-01-01 00:15']);
});

test('上传内容在点击时固定；缺少开始时间时不擅自填 08:00', async () => {
  const { context, elements, evaluate } = sidepanel();
  await Promise.resolve();
  vm.runInContext(read('js/lib/xlsx.full.min.js'), context);
  evaluate(`currentDisplayRows = [{ matchType: 1, zhengCn: '鸳鸯', countDisplay: '1' }]`);
  await evaluate(`fillTimeAndUpload({ date: '2026年09月07日', duration: '30 分钟' })`);
  assert.match(elements.get('status').textContent, /无法解析开始时间/);
  context.chrome.tabs.query = async () => {
    evaluate(`currentDisplayRows = [{ matchType: 1, zhengCn: '绿头鸭', countDisplay: '5' }]`);
    return [{ id: 1, url: 'https://www.birdreport.cn/member/index.html' }];
  };
  const calls = [];
  context.chrome.scripting.executeScript = async (args) => { calls.push(args); return [{ result: true }]; };
  await evaluate(`fillTimeAndUpload({ date: '2026年09月07日', startTime: '11:45', duration: '30 分钟' })`);
  context.uploaded = calls.at(-1).args[0];
  assert.deepEqual(plain(evaluate(`XLSX.utils.sheet_to_json(XLSX.read(uploaded, { type: 'base64' }).Sheets['匹配结果'], { header: 1 })`)), [['中文名', '数量'], ['鸳鸯', '1']]);
  assert.match(elements.get('status').textContent, /请在记录中心确认导入结果/);
});
