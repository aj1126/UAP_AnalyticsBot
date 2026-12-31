// test/ocr-offline-cache.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PDFParse } = require('pdf-parse');

const { ingestDirectory } = require('../src/ingestion/file-ingestion');
const { REPO_ROOT } = require('../src/ingestion/ocr-config');

// Not committed (*.traineddata is gitignored), so a clean checkout has none and
// the tests that need real OCR are skipped there.
const LOCAL_DATA = path.join(REPO_ROOT, 'eng.traineddata');
const CACHE_FILE = '.analytics_cache.json';

// A one-page PDF whose text layer is too short for the parser to trust, so the
// ingester takes the scanned-PDF (rasterize + OCR) path.
function buildPdf(text) {
    const stream = `BT /F1 48 Tf 40 80 Td (${text}) Tj ET`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let body = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
        const offset = body.length;
        body += `${i + 1} 0 obj\n${object}\nendobj\n`;
        return offset;
    });
    const xref = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, 'latin1');
}

async function buildPng(pdf) {
    const parser = new PDFParse({ data: new Uint8Array(pdf) });
    try {
        const { pages } = await parser.getScreenshot({ partial: [1], scale: 2, imageDataUrl: false });
        return Buffer.from(pages[0].data);
    } finally {
        await parser.destroy();
    }
}

// Runs fn in a throwaway folder that is also the cwd, so the cache under test is
// that folder's own and never the repository's .analytics_cache.json.
async function withWorkspace(fn) {
    const cwd = process.cwd();
    const saved = { dir: process.env.UAP_TESSDATA_DIR, offline: process.env.UAP_OCR_OFFLINE };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'uap-ocr-cache-'));
    const source = path.join(root, 'source');
    const tessdata = path.join(root, 'tessdata');
    await fs.mkdir(source);
    await fs.mkdir(tessdata);
    const restore = (name, value) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    };

    try {
        process.chdir(root);
        process.env.UAP_TESSDATA_DIR = tessdata;
        process.env.UAP_OCR_OFFLINE = '1';
        await fn({
            source,
            tessdata,
            read: async () => {
                const { files } = await ingestDirectory(source, { workers: 1, translate: false });
                return Object.fromEntries(files.map((file) => [file.fileName, file.textContent]));
            },
            readCache: async () => JSON.parse(await fs.readFile(path.join(root, CACHE_FILE), 'utf-8')),
            writeCache: (cache) => fs.writeFile(path.join(root, CACHE_FILE), JSON.stringify(cache)),
        });
    } finally {
        process.chdir(cwd);
        restore('UAP_TESSDATA_DIR', saved.dir);
        restore('UAP_OCR_OFFLINE', saved.offline);
        await fs.rm(root, { recursive: true, force: true });
    }
}

async function hasLocalData() {
    return fs.access(LOCAL_DATA).then(() => true, () => false);
}

test('a file read without language data is read again once the data is there', async (t) => {
    if (!(await hasLocalData())) return t.skip('eng.traineddata is not in the repository root');

    await withWorkspace(async ({ source, tessdata, read }) => {
        const pdf = buildPdf('ROSWELL 1947');
        await fs.writeFile(path.join(source, 'scan.pdf'), pdf);
        await fs.writeFile(path.join(source, 'photo.png'), await buildPng(pdf));

        const first = await read();
        await fs.copyFile(LOCAL_DATA, path.join(tessdata, 'eng.traineddata'));
        const second = await read();
        t.diagnostic(`first read:  ${JSON.stringify(first)}`);
        t.diagnostic(`second read: ${JSON.stringify(second)}`);

        assert.deepEqual(first, { 'photo.png': '', 'scan.pdf': '' });
        assert.match(second['photo.png'], /ROSWELL/);
        assert.match(second['scan.pdf'], /ROSWELL/);
    });
});

test('only files whose OCR was skipped stay out of the cache', async () => {
    await withWorkspace(async ({ source, read, readCache, writeCache }) => {
        const pdf = buildPdf('ROSWELL 1947');
        const note = path.join(source, 'note.txt');
        await fs.writeFile(note, 'Roswell event on 2024-01-01');
        await fs.writeFile(path.join(source, 'scan.pdf'), pdf);
        await fs.writeFile(path.join(source, 'photo.png'), await buildPng(pdf));

        await read();
        const cache = await readCache();
        assert.deepEqual(Object.keys(cache.entries), [note]);

        // Mark the cached copy: the second read returns the mark only if it came from the cache.
        cache.entries[note].data.textContent = 'from the cache';
        await writeCache(cache);
        assert.equal((await read())['note.txt'], 'from the cache');
    });
});

test('unusable language data ends the read instead of hanging it, and is not cached', { timeout: 60000 }, async () => {
    await withWorkspace(async ({ source, tessdata, read, readCache }) => {
        await fs.writeFile(path.join(source, 'photo.png'), await buildPng(buildPdf('ROSWELL 1947')));
        const dataFile = path.join(tessdata, 'eng.traineddata');
        await fs.writeFile(dataFile, 'not a language model');

        assert.deepEqual(await read(), { 'photo.png': '' });
        assert.deepEqual((await readCache()).entries, {});
        // Offline there is no way to get the file back, so it must not be deleted
        assert.equal(await fs.readFile(dataFile, 'utf-8'), 'not a language model');
    });
});
