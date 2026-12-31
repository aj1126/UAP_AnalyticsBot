// TEMPORARY: removed by the next commit. OCR text from pdf-parse page images vs MuPDF.
'use strict';
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const RAW = 'https://raw.githubusercontent.com/ocrmypdf/OCRmyPDF/main/tests/resources/';
const SAMPLES = ['vector', 'type3_font_nomapping', 'truetype_font_nomapping'];
const LINN = new Set(['linn', 'ccitt', 'jbig2', 'skew', 'rotated_skew']);
const MAX_PAGES = 4;

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const words = (s) => norm(s).toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [];
function distance(a, b) {
    let prev = Uint32Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const row = new Uint32Array(b.length + 1); row[0] = i;
        for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = row;
    }
    return prev[b.length];
}
const accuracy = (got, want) => { const w = norm(want); return Math.max(0, 1 - distance(norm(got), w) / Math.max(1, w.length)); };
function recall(got, want) {
    const have = new Map(); for (const w of words(got)) have.set(w, (have.get(w) || 0) + 1);
    const all = words(want); let hit = 0;
    for (const w of all) if (have.get(w) > 0) { hit++; have.set(w, have.get(w) - 1); }
    return hit / Math.max(1, all.length);
}
const pct = (x) => (100 * x).toFixed(1).padStart(5);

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


const { execFileSync } = require('node:child_process');
const skip = process.versions.node.startsWith('20.');
const child = (code) => execFileSync(process.execPath, ['-e', code], { timeout: 200000, cwd: path.join(__dirname, '..', '..'), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

// 120 distinct pages at letter size: does memory stay flat?
test('memory over many pages', { skip }, () => {
    for (const kind of ['asis', 'destroy', 'gc']) console.log(child(`
        const fs = require('fs');
        const src = fs.readFileSync('test/zz-compare/clean-200dpi-g4.pdf');
        const at = src.indexOf('/Subtype /Image'); const start = src.indexOf('stream\\n', at) + 7; const end = src.indexOf('\\nendstream', start);
        const dict = src.subarray(src.lastIndexOf('<<', at), start - 7).toString('latin1'); const img = src.subarray(start, end);
        const N = 60; const objs = [];
        objs.push('<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count ' + N + ' /Kids [' + Array.from({ length: N }, (_, i) => (3 + 3 * i) + ' 0 R').join(' ') + '] >>');
        for (let i = 0; i < N; i++) { const n = 3 + 3 * i, c = 'q 612 0 0 792 0 0 cm /Im Do Q';
            objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ' + (n + 1) + ' 0 R /Resources << /XObject << /Im ' + (n + 2) + ' 0 R >> >> >>',
                '<< /Length ' + c.length + ' >>\\nstream\\n' + c + '\\nendstream', dict + 'stream\\n' + img.toString('latin1') + '\\nendstream'); }
        let body = '%PDF-1.5\\n'; const off = objs.map((o, i) => { const p = body.length; body += (i + 1) + ' 0 obj\\n' + o + '\\nendobj\\n'; return p; });
        const x = body.length; body += 'xref\\n0 ' + (objs.length + 1) + '\\n0000000000 65535 f \\n' + off.map((o) => String(o).padStart(10, '0') + ' 00000 n \\n').join('') + 'trailer\\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\\nstartxref\\n' + x + '\\n%%EOF\\n';
        const pdf = Buffer.from(body, 'latin1'); fs.writeFileSync('/tmp/sixty.pdf', pdf); const log = []; const t = Date.now();
        const mark = (n) => { if (n % 10 === 0 || n === 1) log.push('p' + n + '=' + Math.round(process.memoryUsage().rss / 1e6)); };
        (async () => {
            const { PDFParse } = require('pdf-parse'); const p = new PDFParse({ data: new Uint8Array(pdf) }); await p.getText();
            const { canvasFactory: f } = await p.load(); const create = f.create.bind(f); const used = [];
            f.create = (w, h) => { const e = create(w, h); used.push(e); return e; };
            require('v8').setFlagsFromString('--expose-gc'); const gc = require('vm').runInNewContext('gc');
            for (let n = 1; n <= N; n++) {
                await p.getScreenshot({ partial: [n], scale: 2, imageDataUrl: false });
                const all = used.splice(0);
                if ('${kind}' === 'destroy') for (const e of all) if (e.canvas) f.destroy(e);
                if ('${kind}' === 'gc') { all.length = 0; gc(); await new Promise(setImmediate); }
                mark(n);
            }
            console.log('MEM ${kind} rssMB', log.join(' '), (Date.now() - t) + 'ms');
        })();`));
});

// eng.traineddata is in the repo root by now, so the tests that need real OCR run
test('memory of the real worker', { skip }, () => {
    console.log(child(`
        const fs = require('fs'), os = require('os'), path = require('path');
        process.env.UAP_TESSDATA_DIR = process.cwd();
        const { ingestDirectory } = require('./src/ingestion/file-ingestion');
        const write = process.stdout.write.bind(process.stdout);
        const log = []; const timer = setInterval(() => log.push(Math.round(process.memoryUsage().rss / 1e6)), 5000);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-')); fs.copyFileSync('/tmp/sixty.pdf', path.join(dir, 'sixty.pdf'));
        process.chdir(dir);
        ingestDirectory(dir, { translate: false }).then(({ files }) => { clearInterval(timer);
            write('\\nWRK pages with ROSS: ' + files[0].textContent.split('JAMES').length + ' rssMB every 5s ' + log.join(' ') + '\\n'); });
    `).split('\n').filter((l) => l.includes('WRK')).join(''));
});

test('real OCR through the worker', { skip }, () => {
    const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
    const out = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'test/pdf-ocr-pages.test.js', 'test/ocr-offline-cache.test.js'], { env, timeout: 200000, cwd: path.join(__dirname, '..', '..'), encoding: 'utf-8' });
    for (const line of out.split('\n')) if (/^(not )?ok|ROSWELL|^# (pass|fail|skipped)/.test(line)) console.log('REAL', line);
});
