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


test('compare', { skip: process.versions.node.startsWith('20.'), timeout: 1500000 }, async () => {
    const mupdf = await import('mupdf');
    const { PDFParse } = require('pdf-parse');
    const { createWorker } = require('tesseract.js');
    const ocr = await createWorker('eng');
    const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json')).replace(/\\/g, '/');
    const extra = { cMapUrl: `${pdfjs}/cmaps/`, cMapPacked: true, wasmUrl: `${pdfjs}/wasm/` };
    const base = { disableFontFace: true, standardFontDataUrl: `${pdfjs}/standard_fonts/` };

    const viaMupdf = (scale) => async (buf) => {
        const doc = mupdf.Document.openDocument(buf, 'application/pdf');
        const out = [];
        for (let i = 0; i < Math.min(MAX_PAGES, doc.countPages()); i++) {
            const page = doc.loadPage(i);
            const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
            out.push(Buffer.from(pix.asPNG())); pix.destroy(); page.destroy();
        }
        doc.destroy();
        return out;
    };
    const viaPdfParse = (scale, options) => async (buf) => {
        const parser = new PDFParse({ data: new Uint8Array(buf), ...base, ...options });
        try {
            const total = (await parser.getInfo()).total; const out = [];
            for (let n = 1; n <= Math.min(MAX_PAGES, total); n++) {
                const shot = await parser.getScreenshot({ partial: [n], scale, imageDataUrl: false, imageBuffer: true });
                out.push(Buffer.from(shot.pages[0].data));
            }
            return out;
        } finally { await parser.destroy(); }
    };
    const variants = {
        'mupdf@2': viaMupdf(2), 'pdfparse@2': viaPdfParse(2, extra), 
        'fontface@2': viaPdfParse(2, { ...extra, disableFontFace: false }),
    };

    const jobs = [];
    const truth = fs.readFileSync(path.join(__dirname, 'truth.txt'), 'utf-8');
    for (const f of ['clean-200dpi-g4.pdf']) jobs.push({ name: f, buf: fs.readFileSync(path.join(__dirname, f)), truth });
    jobs.push({ name: 'scanned-three-pages.pdf', buf: fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'scanned-three-pages.pdf')),
        truth: 'SIGHTING REPORT PAGE ONE Observed over ROSWELL on 1947-07-08 Two witnesses signed this statement. CONTINUATION SHEET PAGE TWO Radar contact near ALBUQUERQUE Object held altitude for nine minutes. FINAL SHEET PAGE THREE Case closed at PHOENIX field office No further action was recommended.' });
    jobs.push({ name: 'live-helvetica.pdf', buf: buildPdf('ROSWELL 1947'), truth: 'ROSWELL 1947' });
    const get = async (n) => { const r = await fetch(RAW + n); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
    const linnTruth = (await get('linn.txt')).toString('utf-8');
    for (const s of SAMPLES) try { jobs.push({ name: `${s}.pdf`, buf: await get(`${s}.pdf`), truth: LINN.has(s) ? linnTruth : null }); } catch (e) { console.log('SKIP', e.message); }

    console.log('CMP file | variant | pages | words | charAcc% | wordRecall% | simToMupdf@2% | renderMs | ocrMs | rssMB');
    for (const job of jobs) {
        let ref = null;
        for (const [name, render] of Object.entries(variants)) {
            try {
                let t = Date.now(); const images = await render(job.buf); const r = Date.now() - t;
                t = Date.now(); let text = '';
                for (const image of images) text += (await ocr.recognize(image)).data.text + '\n';
                const o = Date.now() - t;
                if (name === 'mupdf@2') ref = text;
                console.log('CMP', [job.name, name, images.length, words(text).length, job.truth ? pct(accuracy(text, job.truth)) : '  -  ',
                    job.truth ? pct(recall(text, job.truth)) : '  -  ', ref === null ? '-' : pct(accuracy(text, ref)), r, o, Math.round(process.memoryUsage().rss / 1e6)].join(' | '));
                if (name.endsWith('@2')) console.log('TXT', job.name, name, JSON.stringify(norm(text).slice(0, 700)));
            } catch (e) { console.log('CMP', job.name, '|', name, '| ERROR', e.message); }
        }
    }
    await ocr.terminate();
});

const { execFileSync } = require('node:child_process');
const skip = process.versions.node.startsWith('20.');
const child = (code) => execFileSync(process.execPath, ['-e', code], { timeout: 120000, cwd: path.join(__dirname, '..', '..'), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

test('jpeg2000 without wasmUrl', { skip }, () => {
    for (const wasm of ['', "wasmUrl: 'node_modules/pdfjs-dist/wasm/',"]) console.log('JPX', wasm || 'no wasmUrl', child(`
        const { PDFParse } = require('pdf-parse'); const fs = require('fs');
        (async () => {
            const p = new PDFParse({ data: new Uint8Array(fs.readFileSync('test/zz-compare/jpeg2000-200dpi.pdf')), ${wasm} });
            const s = await p.getScreenshot({ partial: [1], scale: 2, imageDataUrl: false });
            const { createWorker } = require('tesseract.js'); const w = await createWorker('eng');
            const t = (await w.recognize(Buffer.from(s.pages[0].data))).data.text; await w.terminate();
            console.log('png bytes', s.pages[0].data.length, 'ocr chars', t.trim().length);
        })();`).replace(/\n/g, ' '));
});

// 120 distinct pages at letter size: does memory stay flat?
test('memory over many pages', { skip }, () => {
    for (const kind of ['pdfparse', 'mupdf']) console.log(child(`
        const fs = require('fs');
        const src = fs.readFileSync('test/zz-compare/clean-200dpi-g4.pdf');
        const at = src.indexOf('/Subtype /Image'); const start = src.indexOf('stream\\n', at) + 7; const end = src.indexOf('\\nendstream', start);
        const dict = src.subarray(src.lastIndexOf('<<', at), start - 7).toString('latin1'); const img = src.subarray(start, end);
        const N = 120; const objs = [];
        objs.push('<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count ' + N + ' /Kids [' + Array.from({ length: N }, (_, i) => (3 + 3 * i) + ' 0 R').join(' ') + '] >>');
        for (let i = 0; i < N; i++) { const n = 3 + 3 * i, c = 'q 612 0 0 792 0 0 cm /Im Do Q';
            objs.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ' + (n + 1) + ' 0 R /Resources << /XObject << /Im ' + (n + 2) + ' 0 R >> >> >>',
                '<< /Length ' + c.length + ' >>\\nstream\\n' + c + '\\nendstream', dict + 'stream\\n' + img.toString('latin1') + '\\nendstream'); }
        let body = '%PDF-1.5\\n'; const off = objs.map((o, i) => { const p = body.length; body += (i + 1) + ' 0 obj\\n' + o + '\\nendobj\\n'; return p; });
        const x = body.length; body += 'xref\\n0 ' + (objs.length + 1) + '\\n0000000000 65535 f \\n' + off.map((o) => String(o).padStart(10, '0') + ' 00000 n \\n').join('') + 'trailer\\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\\nstartxref\\n' + x + '\\n%%EOF\\n';
        const pdf = Buffer.from(body, 'latin1'); const log = []; const t = Date.now();
        const mark = (n) => { if (n % 15 === 0 || n === 1) log.push('p' + n + '=' + Math.round(process.memoryUsage().rss / 1e6)); };
        (async () => {
            if ('${kind}' === 'mupdf') { const m = await import('mupdf'); const d = m.Document.openDocument(pdf, 'application/pdf');
                for (let n = 1; n <= N; n++) { const p = d.loadPage(n - 1); const x = p.toPixmap(m.Matrix.scale(2, 2), m.ColorSpace.DeviceRGB, false); x.asPNG(); x.destroy(); p.destroy(); mark(n); }
            } else { const { PDFParse } = require('pdf-parse'); const p = new PDFParse({ data: new Uint8Array(pdf) }); await p.getText();
                for (let n = 1; n <= N; n++) { await p.getScreenshot({ partial: [n], scale: 2, imageDataUrl: false }); mark(n); } }
            console.log('MEM ${kind} rssMB', log.join(' '), (Date.now() - t) + 'ms');
        })();`));
});

// eng.traineddata is in the repo root by now, so the tests that need real OCR run
test('real OCR through the worker', { skip }, () => {
    const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
    const out = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'test/pdf-ocr-pages.test.js', 'test/ocr-offline-cache.test.js'], { env, timeout: 120000, cwd: path.join(__dirname, '..', '..'), encoding: 'utf-8' });
    for (const line of out.split('\n')) if (/^(not )?ok|ROSWELL|^# (pass|fail|skipped)/.test(line)) console.log('REAL', line);
});
