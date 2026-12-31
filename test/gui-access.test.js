process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '../src/gui/server.js');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uap-gui-access-')));
const folder = path.join(base, 'reports');
fs.mkdirSync(folder);
fs.writeFileSync(path.join(folder, 'sighting.txt'), 'Date: 1947-07-08\nLocation: Roswell\n');
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

// Made up on every run, so there is no password in this file
const newPassword = () => crypto.randomBytes(18).toString('base64url');

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

function canConnect(host, port) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const finish = (connected) => {
            socket.destroy();
            resolve(connected);
        };
        socket.setTimeout(2000, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

// Starts the page the way `npm run gui` does. Settles once it answers or has ended.
async function startGui(t, { args = [], env = {} } = {}) {
    const port = await freePort();
    const childEnv = { ...process.env, NODE_ENV: 'test', PORT: String(port) };
    delete childEnv.UAP_GUI_FOLDER;
    delete childEnv.UAP_GUI_PASSWORD;
    const child = spawn(process.execPath, [SERVER, ...args], {
        cwd: base, // not the folder: on Node 20 the data store writes a file where it runs
        env: { ...childEnv, ...env },
        windowsHide: true
    });
    const gui = { port, exitCode: null, output: '' };
    child.stdout.on('data', (chunk) => { gui.output += chunk; });
    child.stderr.on('data', (chunk) => { gui.output += chunk; });
    const ended = new Promise((resolve) => child.once('close', (code) => {
        gui.exitCode = code;
        resolve();
    }));
    t.after(async () => {
        child.kill();
        await ended;
    });

    const deadline = Date.now() + 20000;
    while (gui.exitCode === null && Date.now() < deadline) {
        if (await canConnect('127.0.0.1', port)) return gui;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.notEqual(gui.exitCode, null, `The page neither answered nor ended:\n${gui.output}`);
    return gui;
}

function request(port, { host = '127.0.0.1', method = 'GET', url = '/', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port, method, path: url, headers, agent: false }, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.once('error', reject);
        req.end(body);
    });
}

const signIn = (password, user = 'phone') => ({
    Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
});

// This PC's addresses other than 127.0.0.1. On Linux and Windows 127.0.0.2 also reaches a
// server that listens on all addresses, so the check works with no network connected.
function otherAddresses() {
    const network = Object.values(os.networkInterfaces()).flat()
        .filter((entry) => !entry.internal && !entry.address.startsWith('fe80'))
        .map((entry) => entry.address);
    return ['127.0.0.2', ...network];
}

test('by default the page answers on 127.0.0.1 and on no other address', async (t) => {
    const gui = await startGui(t);
    assert.equal((await request(gui.port)).status, 200);
    for (const address of otherAddresses()) {
        assert.equal(await canConnect(address, gui.port), false, `answers on ${address}`);
    }
});

test('by default another website open on this PC cannot read the page', async (t) => {
    const gui = await startGui(t);

    await t.test('no permission for other sites', async () => {
        const res = await request(gui.port, { url: '/api/browse' });
        assert.equal(res.status, 200);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
    });

    await t.test('a request sent by another site is refused', async () => {
        const res = await request(gui.port, {
            method: 'POST',
            url: '/api/analyze',
            headers: { Origin: 'http://other-site.example' },
            body: JSON.stringify({ path: folder })
        });
        assert.equal(res.status, 403);
    });

    await t.test('a site whose name points at 127.0.0.1 is refused', async () => {
        const res = await request(gui.port, {
            url: '/api/browse',
            headers: { Host: `other-site.example:${gui.port}` }
        });
        assert.equal(res.status, 403);
    });

    await t.test('the page itself still works as localhost', async () => {
        const site = `localhost:${gui.port}`;
        const res = await request(gui.port, {
            method: 'POST',
            url: '/api/datapools',
            headers: { Host: site, Origin: `http://${site}` },
            body: JSON.stringify({ name: 'Same page', description: '' })
        });
        assert.equal(res.status, 200);
    });
});

test('phone mode does not start without a password', async (t) => {
    const cases = {
        'none set': {},
        'empty': { UAP_GUI_PASSWORD: '' },
        'only spaces': { UAP_GUI_PASSWORD: ' '.repeat(12) },
        'too short': { UAP_GUI_PASSWORD: newPassword().slice(0, 7) }
    };
    for (const [name, env] of Object.entries(cases)) {
        await t.test(name, async (t) => {
            const gui = await startGui(t, {
                args: ['--phone'],
                env: { UAP_GUI_FOLDER: folder, ...env }
            });
            assert.equal(gui.exitCode, 1, 'the page started');
            assert.match(gui.output, /UAP_GUI_PASSWORD/);
        });
    }
});

test('phone mode does not start without a chosen folder', async (t) => {
    const gui = await startGui(t, {
        args: ['--phone'],
        env: { UAP_GUI_PASSWORD: newPassword() }
    });
    assert.equal(gui.exitCode, 1, 'the page started');
    assert.match(gui.output, /UAP_GUI_FOLDER/);
});

test('phone mode asks for the password on every address of the page', async (t) => {
    const password = newPassword();
    const gui = await startGui(t, {
        args: ['--phone'],
        env: { UAP_GUI_FOLDER: folder, UAP_GUI_PASSWORD: password }
    });
    assert.equal(gui.exitCode, null, gui.output);

    const routes = [
        ['GET', '/'],
        ['GET', '/api/browse'],
        ['GET', `/api/browse?path=${encodeURIComponent(folder)}`],
        ['POST', '/api/analyze'],
        ['GET', '/api/telemetry'],
        ['GET', '/api/ingestions'],
        ['POST', '/api/ingestions'],
        ['DELETE', '/api/ingestions/1'],
        ['GET', '/api/datapools'],
        ['POST', '/api/datapools'],
        ['DELETE', '/api/datapools/1'],
        ['POST', '/api/datapools/1/ingestions'],
        ['DELETE', '/api/datapools/1/ingestions/1'],
        ['GET', '/api/datapools/1/analyze'],
        ['GET', '/no-such-page'],
        ['OPTIONS', '/']
    ];
    for (const [method, url] of routes) {
        await t.test(`${method} ${url.split('?')[0]}`, async () => {
            const attempts = {
                'no password': {},
                'wrong password': signIn(newPassword()),
                'empty password': signIn(''),
                'password in the user name': signIn('', password),
                'not a sign-in': { Authorization: 'Basic' }
            };
            for (const [name, headers] of Object.entries(attempts)) {
                const res = await request(gui.port, { method, url, headers });
                assert.equal(res.status, 401, name);
                assert.match(res.headers['www-authenticate'] || '', /^Basic /, name);
                assert.doesNotMatch(res.text, /sighting|<title>UAP/, name);
            }
        });
    }

    await t.test('the right password opens the page and its data', async () => {
        const page = await request(gui.port, { headers: signIn(password) });
        assert.equal(page.status, 200);
        assert.match(page.text, /<title>UAP AnalyticsBot Dashboard<\/title>/);
        const list = await request(gui.port, { url: '/api/browse', headers: signIn(password) });
        assert.deepEqual(JSON.parse(list.text).files, ['sighting.txt']);
    });

    await t.test('other devices can reach it, and need the password too', async (t) => {
        const reachable = [];
        for (const address of otherAddresses()) {
            if (await canConnect(address, gui.port)) reachable.push(address);
        }
        if (reachable.length === 0) return t.skip('no second address on this machine');
        for (const host of reachable) {
            assert.equal((await request(gui.port, { host })).status, 401, host);
            assert.equal((await request(gui.port, { host, headers: signIn(password) })).status, 200, host);
        }
    });

    await t.test('the password is not printed', () => {
        assert.equal(gui.output.includes(password), false);
    });
});
