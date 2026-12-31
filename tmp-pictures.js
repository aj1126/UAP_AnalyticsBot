// Temporary: drives the machine's own Chrome over its debugging port. Only 127.0.0.1 is opened.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const before = path.resolve(process.argv[2]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const folder = '/tmp/UAP-sample-reports';
const sample = {
  'harbor-point-log.txt': 'Date: 1952-07-19\nLocation: Harbor Point\nRadar operators tracked a bright object above the harbor. The object hovered, then climbed. Radar contact ended at midnight. Sample text, made up.\n',
  'mill-creek-witness.txt': 'Date: 1965-12-09\nLocation: Mill Creek\nA witness described an orange object moving silently above the creek. The object left no trace. Sample text, made up.\n',
  'notes-without-date.txt': 'Radar notes about an object, with no date and no place. Sample text, made up.\n',
  'Release 01/ridge-summary.txt': 'Date: 1978-05-02\nLocation: Pine Ridge\nTwo pilots reported the object near the ridge. Sample text, made up.\n',
  'Release 02/a-very-long-file-name-from-an-archive-scan-page-0001-of-0240.txt': 'Date: 1984-03-24\nLocation: Pine Ridge\nSample text, made up.\n'
};
for (const [name, text] of Object.entries(sample)) {
  fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  fs.writeFileSync(path.join(folder, name), text);
}
// The shape renderAnalytics() in index.html expects, which is not what the server sends
const filled = {
  descriptive: {
    filesIngested: 5, totalWords: 1284,
    keywords: [['radar', 42], ['object', 38], ['witness', 21], ['harbor', 17], ['pilots', 12], ['ridge', 11], ['orange', 9], ['silently', 6]],
    locations: [['Harbor Point', 7], ['Mill Creek', 4], ['Pine Ridge', 3]],
    dates: [['1952-07-19', 3], ['1965-12-09', 2], ['1978-05-02', 1], ['1984-03-24', 1]]
  },
  diagnostic: { locationWordCorrelations: {
    'Harbor Point': { count: 7, keywords: { radar: 12, object: 9, harbor: 8, midnight: 2 } },
    'Mill Creek': { count: 4, keywords: { witness: 6, orange: 5, silently: 3 } } } },
  predictive: { futureHotspots: [['Harbor Point', 0.71], ['Pine Ridge', 0.22]], activityMomentum: 'Stable' },
  prescriptive: {
    metadataAlerts: [{ severity: 'critical', file: 'notes-without-date.txt', recommendation: 'Add a date and a location so that this file counts in the timeline.' }],
    restructureGuide: [{ topic: 'radar', targetFolder: 'topics/radar' }] }
};
const password = crypto.randomBytes(18).toString('base64url');
const servers = [];
function start(dir, port, args, env) {
  const child = spawn('node', ['src/gui/server.js', ...args], { cwd: args.length ? dir : folder,
    env: { ...process.env, NODE_ENV: 'test', PORT: String(port), ...env }, stdio: 'inherit' });
  servers.push(child);
}
start(process.cwd(), 4001, ['--phone'], { UAP_GUI_FOLDER: folder, UAP_GUI_PASSWORD: password });
servers.push(spawn('node', [path.join(before, 'src/gui/server.js')], { cwd: folder, env: { ...process.env, NODE_ENV: 'test', PORT: '4002' }, stdio: 'inherit' }));
servers.push(spawn('google-chrome', ['--headless=new', '--no-sandbox', '--remote-debugging-port=9333', '--user-data-dir=/tmp/chrome-profile', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' }));

(async () => {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await wait(500);
    target = await fetch('http://127.0.0.1:9333/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0; const pending = new Map();
  let useFilled = false, asked = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject, method }); ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result); return; }
    if (m.method === 'Fetch.authRequired') {
      asked++;
      send('Fetch.continueWithAuth', { requestId: m.params.requestId, authChallengeResponse: { response: 'ProvideCredentials', username: 'phone', password } });
    } else if (m.method === 'Fetch.requestPaused') {
      const { requestId, request } = m.params;
      if (useFilled && request.url.endsWith('/api/analyze')) {
        send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(filled)).toString('base64') });
      } else send('Fetch.continueRequest', { requestId });
    } else if (m.method === 'Page.javascriptDialogOpening') {
      console.log('DIALOG', m.params.message); send('Page.handleJavaScriptDialog', { accept: true });
    } else if (m.method === 'Runtime.exceptionThrown') console.log('PAGE ERROR', m.params.exceptionDetails.text);
  };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Fetch.enable', { handleAuthRequests: true, patterns: [{ urlPattern: '*' }] });
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(expression + ' ' + JSON.stringify(r.exceptionDetails.exception?.description));
    return r.result.value;
  };
  const size = (width, height, mobile = true) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  const open = async (port) => { await send('Page.navigate', { url: `http://127.0.0.1:${port}/` }); await wait(2500); };
  // A tap at the middle of the element, so something lying on top of it would get the tap instead
  const tap = async (selector) => {
    const [x, y] = await js(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await wait(700);
  };
  const check = (label) => js(`(() => {
      const side = document.querySelector('.sidebar').getBoundingClientRect();
      const wide = [...document.querySelectorAll('.main-content *')].filter((e) => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.tabs') && !e.closest('.card')).length;
      return { width: innerWidth, pageWidth: document.documentElement.scrollWidth, menuCovers: Math.max(0, Math.min(side.right, innerWidth)), main: Math.round(document.querySelector('.main-content').getBoundingClientRect().width), tooWide: wide };
    })()`).then((r) => console.log('CHECK', label, JSON.stringify(r)));
  const shoot = async (name) => {
    await check(name);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    console.log(`PNG-BEGIN ${name}`);
    for (let i = 0; i < data.length; i += 3000) console.log(`PNG ${data.slice(i, i + 3000)}`);
    console.log('PNG-END');
  };
  const analyze = '.sidebar > div:last-child .btn';

  await size(390, 844);
  await open(4002);
  await tap(analyze); await wait(1500);
  await shoot('00-before-main');

  await open(4001);
  console.log('PASSWORD ASKED', asked);
  await shoot('01-menu-closed');
  await tap('#folderToggle');
  await shoot('02-menu-open');
  await tap('.explorer-item.folder');
  await shoot('02b-menu-inner-folder');
  await tap('.explorer-item.parent-dir');
  await tap('.folder-close'); await check('closed with Close');
  await tap('#folderToggle');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 375, y: 500, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 375, y: 500, button: 'left', clickCount: 1 });
  await wait(500); await check('closed by tapping beside it');
  await tap('#folderToggle'); await tap(analyze); await wait(1500);
  await shoot('03-report-real');
  console.log('REAL REPORT TEXT', JSON.stringify(await js(`document.getElementById('descriptivePanel').innerText`)));

  useFilled = true;
  await tap('#folderToggle'); await tap(analyze); await wait(500);
  await shoot('04-report-filled');
  await js('window.scrollTo(0, 600)'); await wait(300);
  await shoot('05-report-filled-scrolled');
  await js('window.scrollTo(0, 0)');
  await tap(`[onclick="switchTab('diagnostic')"]`); await shoot('06-diagnostic');
  await tap(`[onclick="switchTab('prescriptive')"]`); await shoot('07-prescriptive');
  await tap(`[onclick="switchTab('telemetry')"]`); await shoot('08-telemetry');
  await tap(`[onclick="switchTab('datapools')"]`);
  await js(`(async () => { document.getElementById('poolName').value = 'Sample pool'; await saveNewIngestion(); await createNewPool(); })()`); await wait(1000);
  await js(`(async () => { const p = (await (await fetch('/api/datapools')).json())[0], i = (await (await fetch('/api/ingestions')).json())[0]; await fetch('/api/datapools/' + p.id + '/ingestions', { method: 'POST', body: JSON.stringify({ ingestionId: i.id }) }); await loadIngestions(); })()`); await wait(700);
  await shoot('09-datapools');
  await js(`document.getElementById('datapoolsList').scrollIntoView({ block: 'center' })`); await wait(300);
  await shoot('10-datapools-lower');
  await js('window.scrollTo(0, 0)');
  await tap(`[onclick="switchTab('descriptive')"]`);
  await size(360, 640); await wait(300); await shoot('11-small-phone');
  await size(844, 390); await wait(300); await shoot('12-phone-sideways');
  await tap('#folderToggle'); await shoot('13-phone-sideways-menu');
  await tap('.folder-close');
  await size(1440, 900, false); await wait(300); await shoot('14-desktop');
  await size(1000, 800, false); await wait(300); await check('desktop window 1000 wide');
  servers.forEach((c) => c.kill()); process.exit(0);
})().catch((e) => { console.error('FAILED', e); servers.forEach((c) => c.kill()); process.exit(1); });
