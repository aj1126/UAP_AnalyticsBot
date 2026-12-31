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

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'uap-gui-access-')));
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
async function startGui(t, { args = [], env = {}, nodeArgs = [] } = {}) {
    const port = await freePort();
    const childEnv = { ...process.env, NODE_ENV: 'test', PORT: String(port) };
    delete childEnv.UAP_GUI_FOLDER;
    delete childEnv.UAP_GUI_PASSWORD;
    const child = spawn(process.execPath, [...nodeArgs, SERVER, ...args], {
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

// `from` is the address the request comes from: 127.0.0.2 stands in for a second device
function request(port, { host = '127.0.0.1', method = 'GET', url = '/', headers = {}, body, from } = {}) {
    return new Promise((resolve, reject) => {
        const options = { host, port, method, path: url, headers, agent: false, localAddress: from };
        const req = http.request(options, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        // Stays on after the answer: a refused body can end with a closed connection
        req.on('error', reject);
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
            // The right password starts the count of wrong ones again
            assert.equal((await request(gui.port, { headers: signIn(password) })).status, 200);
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

const phoneMode = (password) => ({
    args: ['--phone'],
    env: { UAP_GUI_FOLDER: folder, UAP_GUI_PASSWORD: password }
});

test('a broken web address gets 400, and the page keeps running', async (t) => {
    const password = newPassword();
    const modes = {
        'normal start': [{}, {}],
        'phone mode, signed in': [phoneMode(password), signIn(password)]
    };
    for (const [name, [options, headers]] of Object.entries(modes)) {
        await t.test(name, async (t) => {
            const gui = await startGui(t, options);
            for (const url of ['//', '///', 'http://[']) {
                assert.equal((await request(gui.port, { url, headers })).status, 400, url);
            }
            assert.equal((await request(gui.port, { headers })).status, 200);
        });
    }
});

test('a request body over 1 MB gets 413, and the page keeps running', async (t) => {
    const gui = await startGui(t);
    const limit = 1024 * 1024;
    const inPieces = { 'Transfer-Encoding': 'chunked' };
    for (const url of ['/api/analyze', '/api/ingestions', '/api/datapools', '/api/datapools/1/ingestions']) {
        await t.test(url, async () => {
            const send = (size, headers) => request(gui.port, { method: 'POST', url, headers, body: 'x'.repeat(size) });
            assert.equal((await send(limit + 1)).status, 413, 'size given up front');
            assert.equal((await send(limit + 1, inPieces)).status, 413, 'size not given');
            assert.equal((await send(limit)).status, 400, '1 MB is read, and is not JSON');
        });
    }
    assert.equal((await request(gui.port)).status, 200);
});

test('five wrong passwords in a row lock that device out for a minute', async (t) => {
    const wrong = async (gui, times, from) => {
        for (let i = 0; i < times; i++) {
            const res = await request(gui.port, { headers: signIn(newPassword()), from });
            assert.equal(res.status, 401, `wrong password ${i + 1}`);
        }
    };
    const right = (gui, password, from) => request(gui.port, { headers: signIn(password), from });

    await t.test('even with the right password, and only that device', async (t) => {
        const password = newPassword();
        const gui = await startGui(t, phoneMode(password));
        await wrong(gui, 5);
        const locked = await right(gui, password);
        assert.equal(locked.status, 429);
        assert.ok(Number(locked.headers['retry-after']) > 50);
        assert.equal((await request(gui.port, { url: '/api/browse' })).status, 429, 'data without a password');
        let other;
        try {
            other = await right(gui, password, '127.0.0.2');
        } catch (error) {
            return t.skip(`no second address on this machine: ${error.code}`);
        }
        assert.equal(other.status, 200, 'another device');
    });

    await t.test('a right password in between starts the count again', async (t) => {
        const password = newPassword();
        const gui = await startGui(t, phoneMode(password));
        await wrong(gui, 4);
        assert.equal((await right(gui, password)).status, 200);
        await wrong(gui, 4);
        assert.equal((await right(gui, password)).status, 200);
        await wrong(gui, 5);
        assert.equal((await right(gui, password)).status, 429);
    });

    await t.test('a request with no password does not count', async (t) => {
        const password = newPassword();
        const gui = await startGui(t, phoneMode(password));
        await wrong(gui, 4);
        for (let i = 0; i < 10; i++) assert.equal((await request(gui.port)).status, 401);
        assert.equal((await right(gui, password)).status, 200);
        await wrong(gui, 4);
        for (let i = 0; i < 10; i++) assert.equal((await request(gui.port)).status, 401);
        await wrong(gui, 1);
        assert.equal((await right(gui, password)).status, 429);
    });

    await t.test('the lock ends after one minute', async (t) => {
        // The page's clock runs 30 times as fast, so its minute takes 2 seconds
        const fastClock = path.join(base, 'fast-clock.js');
        fs.writeFileSync(fastClock, 'const now = Date.now, start = now(); Date.now = () => start + (now() - start) * 30;');
        const password = newPassword();
        const gui = await startGui(t, { ...phoneMode(password), nodeArgs: ['--require', fastClock] });
        await wrong(gui, 5);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.equal((await right(gui, password)).status, 429, 'after half a minute');
        await new Promise((resolve) => setTimeout(resolve, 1300));
        await wrong(gui, 4);
        assert.equal((await right(gui, password)).status, 200, 'after the minute, with a new count');
    });
});

test('phone mode can make a password for one run', async (t) => {
    const args = ['--phone', '--make-password'];
    const made = async (gui) => {
        const line = /Password for this run: (\S+)/;
        for (let i = 0; i < 50 && !line.test(gui.output); i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return gui.output.match(line)?.[1];
    };

    await t.test('12 characters, new each time, and it works', async (t) => {
        const seen = new Set();
        for (let i = 0; i < 2; i++) {
            const gui = await startGui(t, { args, env: { UAP_GUI_FOLDER: folder } });
            assert.equal(gui.exitCode, null, gui.output);
            const password = await made(gui);
            assert.match(password || '', /^[a-z0-9]{12}$/);
            assert.equal((await request(gui.port)).status, 401);
            assert.equal((await request(gui.port, { headers: signIn(password) })).status, 200);
            seen.add(password);
        }
        assert.equal(seen.size, 2);
    });

    await t.test('a password that is already set is used, and is not printed', async (t) => {
        const password = newPassword();
        const gui = await startGui(t, { args, env: { UAP_GUI_FOLDER: folder, UAP_GUI_PASSWORD: password } });
        assert.equal((await request(gui.port, { headers: signIn(password) })).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.match(gui.output, /Dashboard online/);
        assert.equal(gui.output.includes(password), false);
        assert.doesNotMatch(gui.output, /Password for this run/);
    });

    await t.test('a password that is set but too short still stops the start', async (t) => {
        const password = newPassword().slice(0, 7);
        const gui = await startGui(t, { args, env: { UAP_GUI_FOLDER: folder, UAP_GUI_PASSWORD: password } });
        assert.equal(gui.exitCode, 1);
        assert.equal(gui.output.includes(password), false);
    });

    await t.test('gui-phone.bat starts it that way and keeps its window open', () => {
        const bat = fs.readFileSync(path.join(__dirname, '../gui-phone.bat'), 'utf8');
        assert.match(bat, /^cd \/d "%~dp0"$/m);
        assert.match(bat, /^node src\\gui\\server\.js --phone --make-password$/m);
        assert.match(bat, /^pause$/m);
    });
});

test('every answer tells the browser not to store, guess or frame it', async (t) => {
    const password = newPassword();
    const gui = await startGui(t, phoneMode(password));
    const local = await startGui(t);
    const answers = {
        'the page': await request(gui.port, { headers: signIn(password) }),
        'the data': await request(gui.port, { url: '/api/browse', headers: signIn(password) }),
        'no password': await request(gui.port),
        'not found': await request(local.port, { url: '/no-such-page' }),
        'another website': await request(local.port, { headers: { Origin: 'http://other-site.example' } })
    };
    for (const [name, { headers }] of Object.entries(answers)) {
        assert.equal(headers['cache-control'], 'no-store', name);
        assert.equal(headers['x-content-type-options'], 'nosniff', name);
        assert.equal(headers['x-frame-options'], 'DENY', name);
        assert.match(headers['content-security-policy'] || '', /frame-ancestors 'none'/, name);
    }
});
