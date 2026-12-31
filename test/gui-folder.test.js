process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const startedIn = process.cwd();
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'uap-gui-folder-')));
const chosen = path.join(base, 'reports');
const inner = path.join(chosen, 'inner');
const outside = path.join(base, 'private');
const sibling = path.join(base, 'reports-private');
const elsewhere = path.join(base, 'started-here');
for (const dir of [inner, path.join(outside, 'deep'), sibling, elsewhere]) {
    fs.mkdirSync(dir, { recursive: true });
}

// One word that only the chosen folder has, and one that only the others have
const ALLOWED = 'saucerword';
const SECRET = 'secretword';
fs.writeFileSync(path.join(chosen, 'report.txt'), `${ALLOWED} ${ALLOWED}\nLocation: Roswell\n`);
fs.writeFileSync(path.join(inner, 'inner.txt'), `${ALLOWED}\n`);
for (const dir of [outside, path.join(outside, 'deep'), sibling]) {
    fs.writeFileSync(path.join(dir, `${SECRET}.txt`), `${SECRET} ${SECRET} ${SECRET}\n`);
}

// 'junction' needs no admin rights on Windows; other systems ignore it
fs.symlinkSync(outside, path.join(chosen, 'link-out'), 'junction');
let linkedFile = true;
try {
    fs.symlinkSync(path.join(outside, `${SECRET}.txt`), path.join(chosen, 'linked.txt'), 'file');
} catch {
    linkedFile = false; // Windows without Developer Mode
}

process.env.UAP_GUI_FOLDER = chosen;
process.chdir(elsewhere);

const datapoolDb = require('../src/datapools/datapool-db');
datapoolDb.setDatabasePath(path.join(base, 'pools.db'), path.join(base, 'pools.json'));
const server = require('../src/gui/server');

let port;
test.before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
});
test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    datapoolDb.setDatabasePath(':memory:');
    process.chdir(startedIn);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

// http.request and not fetch: it sends the address exactly as written here
function request(method, url, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false }, (res) => {
            let text = '';
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }));
        });
        req.once('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

const insideChosen = (dir) => dir === chosen || dir.startsWith(chosen + path.sep);

const outsidePaths = {
    'another folder': outside,
    'a file in another folder': path.join(outside, `${SECRET}.txt`),
    'the folder above': path.dirname(chosen),
    'two dots after the chosen folder': `${chosen}${path.sep}..${path.sep}private`,
    'two dots alone': `..${path.sep}private`,
    'a folder whose name starts the same': sibling,
    'a link that points out': path.join(chosen, 'link-out'),
    'a folder behind that link': path.join(chosen, 'link-out', 'deep'),
    'the top of the drive': path.parse(chosen).root
};

test('the page opens in the chosen folder and moves around inside it', async () => {
    const top = (await request('GET', '/api/browse')).json();
    assert.equal(top.currentPath, chosen);
    assert.equal(top.parentPath, null, 'offers the folder above');
    assert.deepEqual(top.directories, ['inner']);

    const sub = (await request('GET', `/api/browse?path=${encodeURIComponent(inner)}`)).json();
    assert.equal(sub.currentPath, inner);
    assert.equal(sub.parentPath, chosen);
    assert.deepEqual(sub.files, ['inner.txt']);
});

test('an edited web address cannot list another folder', async (t) => {
    const addresses = {
        ...Object.fromEntries(Object.entries(outsidePaths)
            .map(([name, target]) => [name, encodeURIComponent(target)])),
        'dots and slashes in percent codes': '%2e%2e%2fprivate',
        'percent codes in percent codes': '%252e%252e%252fprivate',
        'dots with backslashes': '%2e%2e%5cprivate',
        'the chosen folder, then dots with backslashes':
            `${encodeURIComponent(chosen)}%5c%2e%2e%5cprivate`,
        'a zero byte': `${encodeURIComponent(chosen)}%00`,
        'a Windows drive': encodeURIComponent('C:\\Windows'),
        'a Windows drive with no slash': 'C:',
        'a Windows device path': encodeURIComponent(`\\\\?\\${outside}`),
        'a Windows network share': encodeURIComponent('\\\\localhost\\C$'),
        'a folder that does not exist': encodeURIComponent(path.join(base, 'nothing-here'))
    };
    for (const [name, address] of Object.entries(addresses)) {
        await t.test(name, async () => {
            const res = await request('GET', `/api/browse?path=${address}`);
            assert.equal(res.text.includes(SECRET), false, res.text);
            if (res.status === 200) {
                const { currentPath } = res.json();
                assert.ok(insideChosen(currentPath), `listed ${currentPath}`);
            } else {
                assert.equal(res.status, 403);
            }
        });
    }
});

test('Analyze Folder and Save Snapshot refuse another folder', async (t) => {
    for (const [name, target] of Object.entries(outsidePaths)) {
        // Reading the whole drive on main would take too long
        if (name === 'the top of the drive') continue;
        await t.test(name, async () => {
            const report = await request('POST', '/api/analyze', { path: target });
            assert.equal(report.text.includes(SECRET), false, 'read by Analyze Folder');
            assert.equal(report.status, 403);

            const saved = await request('POST', '/api/ingestions', { name: `Try ${name}`, path: target });
            assert.equal(saved.status, 403, 'read by Save Snapshot');
        });
    }
});

test('Analyze Folder reads the chosen folder, but no file that is a link out of it', async (t) => {
    const res = await request('POST', '/api/analyze', { path: chosen });
    assert.equal(res.status, 200, res.text);
    assert.ok(res.text.includes(ALLOWED));
    if (!linkedFile) return t.skip('this Windows account may not make file links');
    assert.equal(res.text.includes(SECRET), false);
    assert.equal(res.json().descriptive.fileCount, 2);
});

test('snapshots saved earlier from another folder stay hidden', async (t) => {
    const file = (dir, word) => ({
        filePath: path.join(dir, `${word}.txt`),
        fileName: `${word}.txt`,
        relativePath: `${word}.txt`,
        extension: '.txt',
        size: 30,
        modifiedAt: '2026-12-31T00:00:00.000Z',
        textContent: `${word} ${word}`,
        metadata: {}
    });
    const hiddenId = datapoolDb.saveIngestion('Hidden snapshot', outside, [file(outside, SECRET)]);
    const shownId = datapoolDb.saveIngestion('Shown snapshot', inner, [file(inner, ALLOWED)]);
    const poolId = datapoolDb.createDataPool('Mixed pool', '');
    datapoolDb.linkIngestionToPool(poolId, hiddenId);
    datapoolDb.linkIngestionToPool(poolId, shownId);

    await t.test('in the list of snapshots', async () => {
        const names = (await request('GET', '/api/ingestions')).json().map((entry) => entry.name);
        assert.ok(names.includes('Shown snapshot'));
        assert.equal(names.includes('Hidden snapshot'), false);
    });
    await t.test('in the list of data pools', async () => {
        const pool = (await request('GET', '/api/datapools')).json().find((entry) => entry.name === 'Mixed pool');
        assert.deepEqual(pool.ingestions.map((entry) => entry.name), ['Shown snapshot']);
    });
    await t.test('in the analysis of a data pool', async () => {
        const res = await request('GET', `/api/datapools/${poolId}/analyze`);
        assert.equal(res.status, 200, res.text);
        assert.ok(res.text.includes(ALLOWED));
        assert.equal(res.text.includes(SECRET), false);
    });
    await t.test('and cannot be deleted by number', async () => {
        const saved = () => datapoolDb.getIngestionsList().map((entry) => entry.name);
        for (const number of [hiddenId, `${hiddenId}x`, `0${hiddenId}`]) {
            assert.equal((await request('DELETE', `/api/ingestions/${number}`)).status, 404, `${number}`);
            assert.ok(saved().includes('Hidden snapshot'), `${number}`);
        }
        assert.equal((await request('DELETE', `/api/ingestions/${shownId}`)).status, 200);
        assert.equal(saved().includes('Shown snapshot'), false);
    });
});

test('Analyze Folder and Save Snapshot leave an English copy that you wrote', async () => {
    const foreign = path.join(inner, 'foreign');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'informe.txt'), 'El objeto fue visto por los testigos cerca de la costa en la noche.\n');
    const own = path.join(foreign, 'informe.en.txt');
    fs.writeFileSync(own, 'My own translation\n');
    assert.equal((await request('POST', '/api/analyze', { path: foreign })).status, 200);
    assert.equal(fs.readFileSync(own, 'utf8'), 'My own translation\n');
    fs.appendFileSync(path.join(foreign, 'informe.txt'), 'El informe de los pilotos.\n'); // so that it is read again
    assert.equal((await request('POST', '/api/ingestions', { name: 'Foreign', path: foreign })).status, 200);
    assert.equal(fs.readFileSync(own, 'utf8'), 'My own translation\n');
});

test('the folder check follows Windows rules for drives, shares and capitals', () => {
    const { isInside } = require('../src/gui/access');
    const cases = [
        ['D:\\UAP File Dumps', 'D:\\UAP File Dumps', true],
        ['D:\\UAP File Dumps', 'd:\\uap file dumps\\Release 06', true],
        ['D:\\UAP File Dumps', 'D:/UAP File Dumps/Release 06', true],
        ['D:\\UAP File Dumps', 'D:\\UAP File Dumps\\..notes', true],
        ['D:\\', 'D:\\anything', true],
        ['D:\\UAP File Dumps', 'D:\\', false],
        ['D:\\UAP File Dumps', 'D:\\UAP File Dumps Private', false],
        ['D:\\UAP File Dumps', 'D:\\UAP File Dumps\\..\\Private', false],
        ['D:\\UAP File Dumps', 'C:\\UAP File Dumps', false],
        ['D:\\UAP File Dumps', '\\\\other-pc\\share', false],
        ['D:\\UAP File Dumps', '\\\\?\\D:\\UAP File Dumps', false]
    ];
    for (const [folder, target, expected] of cases) {
        assert.equal(isInside(folder, target, path.win32), expected, `${folder} -> ${target}`);
    }
});

test('a folder set by its short Windows name also takes its long name', async (t) => {
    const { readAccess, resolveInside } = require('../src/gui/access');

    // Both names are real folders here, so that the plain realpathSync keeps the short one, as
    // it does on Windows. The stand-in for the native one answers with the long name.
    await t.test('with a stand-in for Windows', (t) => {
        const long = path.join(base, 'UAP File Dumps');
        const short = path.join(base, 'UAPFIL~1');
        fs.mkdirSync(path.join(long, 'Release 06'), { recursive: true });
        fs.mkdirSync(path.join(short, 'Release 06'), { recursive: true });
        const native = fs.realpathSync.native;
        t.mock.method(fs.realpathSync, 'native', (target) => native(target).replace('UAPFIL~1', 'UAP File Dumps'));

        const access = readAccess([], { UAP_GUI_FOLDER: short });
        assert.equal(access.folder, long);
        assert.equal(resolveInside(access, path.join(long, 'Release 06')), path.join(long, 'Release 06'));
        assert.equal(resolveInside(access, path.join(short, 'Release 06')), path.join(long, 'Release 06'));
        assert.throws(() => resolveInside(access, outside), { status: 403 });
    });

    await t.test('on Windows itself', (t) => {
        if (process.platform !== 'win32') return t.skip('Windows only');
        const { execFileSync } = require('node:child_process');
        const long = path.join(base, 'A folder with a long name');
        fs.mkdirSync(path.join(long, 'inner'), { recursive: true });
        const short = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${long}") do @echo %~sI`],
            { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
        if (!short.includes('~')) return t.skip('short names are off on this drive');
        const access = readAccess([], { UAP_GUI_FOLDER: short });
        assert.equal(resolveInside(access, path.join(long, 'inner')), path.join(long, 'inner'));
        assert.equal(resolveInside(access, path.join(short, 'inner')), path.join(long, 'inner'));
    });
});
