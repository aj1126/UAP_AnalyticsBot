// TEMPORARY: removed by the next commit. OCR text from pdf-parse page images vs MuPDF.
'use strict';
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const RAW = 'https://raw.githubusercontent.com/ocrmypdf/OCRmyPDF/main/tests/resources/';
const SAMPLES = ['linn', 'ccitt', 'jbig2', 'skew', 'rotated_skew', 'c03-29', 'francais', 'kcs', 'masks', 'epson', 'cmyk',
    'palette', 'multipage', 'cardinal', 'vector', 'type3_font_nomapping', 'truetype_font_nomapping'];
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

test('compare', { skip: process.versions.node.startsWith('20.'), timeout: 1500000 }, async () => {
    const mupdf = await import('mupdf');
    const { PDFParse } = require('pdf-parse');
    const { createWorker } = require('tesseract.js');
    const ocr = await createWorker('eng');
    const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json')).replace(/\\/g, '/');
    const extra = { cMapUrl: `${pdfjs}/cmaps/`, cMapPacked: true, wasmUrl: `${pdfjs}/wasm/` };
    const base = { disableFontFace: false, standardFontDataUrl: `${pdfjs}/standard_fonts/` };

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
        'mupdf@2': viaMupdf(2), 'pdfparse@2': viaPdfParse(2, extra), 'mupdf@3': viaMupdf(3), 'pdfparse@3': viaPdfParse(3, extra),
        'pdfparse@2-nowasm': viaPdfParse(2, {}),
    };

    const jobs = [];
    const truth = fs.readFileSync(path.join(__dirname, 'truth.txt'), 'utf-8');
    for (const f of fs.readdirSync(__dirname).filter((f) => f.endsWith('.pdf'))) jobs.push({ name: f, buf: fs.readFileSync(path.join(__dirname, f)), truth });
    jobs.push({ name: 'scanned-three-pages.pdf', buf: fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'scanned-three-pages.pdf')),
        truth: 'SIGHTING REPORT PAGE ONE Observed over ROSWELL on 1947-07-08 Two witnesses signed this statement. CONTINUATION SHEET PAGE TWO Radar contact near ALBUQUERQUE Object held altitude for nine minutes. FINAL SHEET PAGE THREE Case closed at PHOENIX field office No further action was recommended.' });
    const get = async (n) => { const r = await fetch(RAW + n); if (!r.ok) throw new Error(`${n}: HTTP ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
    const linnTruth = (await get('linn.txt')).toString('utf-8');
    for (const s of SAMPLES) try { jobs.push({ name: `${s}.pdf`, buf: await get(`${s}.pdf`), truth: LINN.has(s) ? linnTruth : null }); } catch (e) { console.log('SKIP', e.message); }

    console.log('CMP file | variant | pages | words | charAcc% | wordRecall% | simToMupdf@2% | renderMs | ocrMs | rssMB');
    for (const job of jobs) {
        let ref = null;
        for (const [name, render] of Object.entries(variants)) {
            if (name.endsWith('nowasm') && !/jpeg2000/.test(job.name)) continue;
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
