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
const { ingestDirectory } = require(process.argv[1]);
ingestDirectory(process.argv[2], { workers: 1, translate: false }).then(({ files }) => {
    require('node:fs').writeFileSync(process.argv[3], JSON.stringify(files));
});
`;

// Ingests a folder holding these files (name: content) in its own process: --require
// also applies to the worker threads, which is how the stub gets into them.
async function ingest(contents, { stub = true, env = {} } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'uap-pdf-pages-'));
    try {
        const source = path.join(root, 'source');
        const stubFile = path.join(root, 'ocr-stub.js');
        const output = path.join(root, 'files.json');
        await fs.mkdir(source);
        for (const [name, content] of Object.entries(contents)) {
            await fs.writeFile(path.join(source, name), content);
        }
        await fs.writeFile(stubFile, OCR_STUB);

        const { stderr } = await run(process.execPath, [
            ...(stub ? ['--require', stubFile] : []),
            '-e', INGEST,
            require.resolve('../src/ingestion/file-ingestion'), source, output,
        ], {
            cwd: root,
            // NODE_OPTIONS: a --max-old-space-size there would override the worker limit
            env: { ...process.env, NODE_OPTIONS: '', UAP_TESSDATA_DIR: root, UAP_OCR_OFFLINE: '', ...env },
        });
        const files = JSON.parse(await fs.readFile(output, 'utf-8'));
        return { texts: Object.fromEntries(files.map((file) => [file.fileName, file.textContent])), stderr };
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
}

test('every page of a scanned PDF reaches OCR, in page order', { timeout: 60000 }, async () => {
    const { texts } = await ingest({ 'scan.pdf': await fs.readFile(SCAN) });
    assert.deepEqual(texts['scan.pdf'].split('\n').filter(Boolean), [
        'page-ratio-0.77',
        'page-ratio-0.61',
        'page-ratio-1.29',
    ]);
});

test('OCR returns the words of every scanned page', { timeout: 120000 }, async (t) => {
    if (!(await fs.access(LOCAL_DATA).then(() => true, () => false))) {
        return t.skip('eng.traineddata is not in the repository root');
    }
    const { texts } = await ingest({ 'scan.pdf': await fs.readFile(SCAN) }, {
        stub: false,
        env: { UAP_TESSDATA_DIR: REPO_ROOT, UAP_OCR_OFFLINE: '1' },
    });
    t.diagnostic(JSON.stringify(texts));
    assert.match(texts['scan.pdf'], /ROSWELL[\s\S]*ALBUQUERQUE[\s\S]*PHOENIX/);
});

test('a page that cannot be read is named in a warning and the others are kept', { timeout: 60000 }, async () => {
    const { texts, stderr } = await ingest({ 'scan.pdf': await fs.readFile(SCAN) }, { env: { STUB_FAIL_RATIO: '0.61' } });
    assert.deepEqual(texts['scan.pdf'].split('\n').filter(Boolean), ['page-ratio-0.77', 'page-ratio-1.29']);
    assert.match(stderr, /Page 2 of 3 not read .*scan\.pdf.*stub failure/);
});

test('a worker over its memory limit loses only the file it was reading', { timeout: 60000 }, async () => {
    const { texts, stderr } = await ingest(
        { 'hog.png': '', 'note-1.txt': 'Phoenix', 'note-2.txt': 'Roswell' },
        { env: { UAP_WORKER_MEMORY_MB: '64' } },
    );
    assert.deepEqual(Object.keys(texts).sort(), ['note-1.txt', 'note-2.txt']);
    assert.match(stderr, /Worker stopped, file not read .*hog\.png.*memory limit/);
});
