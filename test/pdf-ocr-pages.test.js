// test/pdf-ocr-pages.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { REPO_ROOT } = require('../src/ingestion/ocr-config');

const run = promisify(execFile);
const LOCAL_DATA = path.join(REPO_ROOT, 'eng.traineddata');

// Three scanned pages (one CCITT G4 image each, no text layer), each a different size
// in points: 612x792, 612x1008 and 792x612. A page's size therefore says which page
// an image came from.
const SCAN = path.join(__dirname, 'fixtures', 'scanned-three-pages.pdf');

// Stands in for tesseract.js, so the test needs no language data and no network. It
// "reads" a page image as its shape, taken from the PNG header. A file named hog.png
// fills the worker's heap instead, like a document that needs too much memory.
const OCR_STUB = `
const Module = require('node:module');
const load = Module._load;
const createWorker = async () => ({
    recognize: async (image) => {
        if (String(image).endsWith('hog.png')) {
            for (const held = []; ; ) held.push(new Array(1000).fill(held.length));
        }
        const png = Buffer.from(image);
        const ratio = (png.readUInt32BE(16) / png.readUInt32BE(20)).toFixed(2);
        if (ratio === process.env.STUB_FAIL_RATIO) throw new Error('stub failure');
        return { data: { text: 'page-ratio-' + ratio } };
    },
    terminate: async () => {},
});
Module._load = function (request, ...rest) {
    if (request === 'tesseract.js') return { createWorker, OEM: { LSTM_ONLY: 1 } };
    return load.call(this, request, ...rest);
};
`;

const INGEST = `
const [, , ingestion, source, output] = process.argv;
require(ingestion).ingestDirectory(source, { workers: 1, translate: false }).then(({ files }) => {
    require('node:fs').writeFileSync(output, JSON.stringify(files));
});
`;

// Gives fn a folder holding these files (name: content) and read(env), which ingests it
// in its own process: --require also applies to the workers, which is how the stub gets
// into them. The cache stays between reads.
async function withFolder(contents, fn, { stub = true } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'uap-pdf-pages-'));
    const source = path.join(root, 'source');
    const stubFile = path.join(root, 'ocr-stub.js');
    const script = path.join(root, 'ingest.js');
    const output = path.join(root, 'files.json');
    const cacheFile = path.join(root, '.analytics_cache.json');

    const read = async (env = {}) => {
        const { stderr } = await run(process.execPath, [
            ...(stub ? ['--require', stubFile] : []),
            script, require.resolve('../src/ingestion/file-ingestion'), source, output,
        ], {
            cwd: root,
            env: { ...process.env, UAP_TESSDATA_DIR: root, UAP_OCR_OFFLINE: '', ...env },
            // Shorter than the tests' own limit, which would leave this process running
            timeout: 50000,
            killSignal: 'SIGKILL',
        });
        const files = JSON.parse(await fs.readFile(output, 'utf-8'));
        const cache = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
        return {
            texts: Object.fromEntries(files.map((file) => [file.fileName, file.textContent])),
            cached: Object.keys(cache.entries).map((file) => path.basename(file)).sort(),
            stderr,
        };
    };

    try {
        await fs.mkdir(source);
        await fs.writeFile(stubFile, OCR_STUB);
        await fs.writeFile(script, INGEST);
        for (const [name, content] of Object.entries(contents)) {
            await fs.writeFile(path.join(source, name), content);
        }
        await fn({ read, cacheFile });
    } finally {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

const lines = (text) => text.split('\n').filter(Boolean);
const ALL_PAGES = ['page-ratio-0.77', 'page-ratio-0.61', 'page-ratio-1.29'];

test('every page of a scanned PDF reaches OCR, in page order', { timeout: 60000 }, async () => {
    await withFolder({ 'scan.pdf': await fs.readFile(SCAN) }, async ({ read }) => {
        const { texts, cached } = await read();
        assert.deepEqual(lines(texts['scan.pdf']), ALL_PAGES);
        assert.deepEqual(cached, ['scan.pdf']);
    });
});

test('OCR returns the words of every scanned page', { timeout: 60000 }, async (t) => {
    if (!(await fs.access(LOCAL_DATA).then(() => true, () => false))) {
        return t.skip('eng.traineddata is not in the repository root');
    }
    await withFolder({ 'scan.pdf': await fs.readFile(SCAN) }, async ({ read }) => {
        const { texts } = await read({ UAP_TESSDATA_DIR: REPO_ROOT, UAP_OCR_OFFLINE: '1' });
        t.diagnostic(JSON.stringify(texts));
        assert.match(texts['scan.pdf'], /ROSWELL[\s\S]*ALBUQUERQUE[\s\S]*PHOENIX/);
    }, { stub: false });
});

test('a page that cannot be read is named in a warning and the others are kept', { timeout: 60000 }, async () => {
    await withFolder({ 'scan.pdf': await fs.readFile(SCAN) }, async ({ read }) => {
        const { texts, stderr } = await read({ STUB_FAIL_RATIO: '0.61' });
        assert.deepEqual(lines(texts['scan.pdf']), ['page-ratio-0.77', 'page-ratio-1.29']);
        assert.match(stderr, /Page 2 of 3 not read .*scan\.pdf.*stub failure/);
    });
});

test('a PDF with a page that failed is read again on the next run', { timeout: 60000 }, async () => {
    await withFolder({ 'scan.pdf': await fs.readFile(SCAN) }, async ({ read }) => {
        assert.deepEqual((await read({ STUB_FAIL_RATIO: '0.61' })).cached, []);
        const second = await read();
        assert.deepEqual(lines(second.texts['scan.pdf']), ALL_PAGES);
        assert.deepEqual(second.cached, ['scan.pdf']);
    });
});

test('a damaged page picture is named in a warning and the PDF is not cached', { timeout: 60000 }, async () => {
    // Page 2's picture now claims to be a JPEG, which its data is not. Same length, so
    // every offset in the file stays right.
    const parts = (await fs.readFile(SCAN)).toString('latin1').split('/CCITTFaxDecode');
    assert.equal(parts.length, 4);
    const damaged = `${parts[0]}/CCITTFaxDecode${parts[1]}/DCTDecode     ${parts[2]}/CCITTFaxDecode${parts[3]}`;

    await withFolder({ 'scan.pdf': Buffer.from(damaged, 'latin1') }, async ({ read }) => {
        const { texts, cached, stderr } = await read();
        assert.match(stderr, /Page 2 of 3 .*damaged.*scan\.pdf/);
        assert.doesNotMatch(stderr, /Page [13] of 3/);
        assert.match(texts['scan.pdf'], /page-ratio-0\.77[\s\S]*page-ratio-1\.29/);
        assert.deepEqual(cached, []);
    });
});

test('files cached before the every-page fix are read again', { timeout: 60000 }, async () => {
    await withFolder({ 'note.txt': 'Phoenix' }, async ({ read, cacheFile }) => {
        await read();
        const cache = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
        for (const entry of Object.values(cache.entries)) entry.data.textContent = 'from the old cache';
        await fs.writeFile(cacheFile, JSON.stringify({ ...cache, version: 1 }));
        assert.equal((await read()).texts['note.txt'].trim(), 'Phoenix');
    });
});

test('a worker over its memory limit loses only the file it was reading', { timeout: 60000 }, async () => {
    await withFolder({ 'hog.png': '', 'note-1.txt': 'Phoenix', 'note-2.txt': 'Roswell' }, async ({ read }) => {
        const { texts, stderr } = await read({
            UAP_WORKER_MEMORY_MB: '64',
            NODE_OPTIONS: '--max-old-space-size=8192', // the worker's own limit must win
        });
        assert.deepEqual(Object.keys(texts).sort(), ['note-1.txt', 'note-2.txt']);
        assert.match(stderr, /Worker stopped, file not read .*hog\.png.*memory limit/);
    });
});
