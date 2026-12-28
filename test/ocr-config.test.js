// test/ocr-config.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ocr = require('../src/ingestion/ocr-config');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'uap-ocr-'));
}

test('OCR config: language data location and offline mode', async (t) => {
    await t.test('defaults to the repository root, not the cwd', () => {
        const dir = ocr.getTessdataDir({});
        assert.equal(dir, path.resolve(__dirname, '..'));
        assert.equal(ocr.getTraineddataPath('eng', {}), path.join(dir, 'eng.traineddata'));
    });

    await t.test('UAP_TESSDATA_DIR overrides the folder', () => {
        const tmp = makeTempDir();
        try {
            assert.equal(ocr.getTessdataDir({ UAP_TESSDATA_DIR: `  ${tmp}  ` }), tmp);
            assert.equal(ocr.getTessdataDir({ UAP_TESSDATA_DIR: '   ' }), ocr.REPO_ROOT);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('online options pin cachePath and leave the CDN fallback in place', () => {
        const tmp = makeTempDir();
        try {
            const opts = ocr.getOcrOptions('eng', { UAP_TESSDATA_DIR: tmp });
            assert.equal(opts.cachePath, tmp);
            assert.equal(typeof opts.logger, 'function');
            assert.equal(opts.langPath, undefined);
            assert.equal(opts.gzip, undefined);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('online mode creates a missing data folder, or names it when it cannot', () => {
        const tmp = makeTempDir();
        try {
            const dir = path.join(tmp, 'not', 'there yet');
            ocr.getOcrOptions('eng', { UAP_TESSDATA_DIR: dir });
            assert.equal(fs.statSync(dir).isDirectory(), true);

            const file = path.join(tmp, 'a-file');
            fs.writeFileSync(file, 'x');
            assert.throws(() => ocr.getOcrOptions('eng', { UAP_TESSDATA_DIR: file }),
                (err) => err.code === ocr.OCR_DATA_UNAVAILABLE && err.message.includes(file));
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('offline mode with no language data fails fast with the folder named', () => {
        const tmp = makeTempDir();
        try {
            const env = { UAP_TESSDATA_DIR: tmp, UAP_OCR_OFFLINE: '1' };
            assert.equal(ocr.isOfflineMode(env), true);
            assert.equal(ocr.hasLocalTraineddata('eng', env), false);
            assert.throws(() => ocr.getOcrOptions('eng', env), (err) => err.message.includes(tmp));
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('offline mode with local data reads only the local folder', () => {
        const tmp = makeTempDir();
        try {
            fs.writeFileSync(path.join(tmp, 'eng.traineddata'), Buffer.from('stub'));
            const env = { UAP_TESSDATA_DIR: tmp, UAP_OCR_OFFLINE: 'TRUE' };
            const opts = ocr.getOcrOptions('eng', env);
            assert.equal(opts.cachePath, tmp);
            assert.equal(opts.langPath, tmp);
            assert.equal(opts.gzip, false);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('an empty traineddata file does not count as present', () => {
        const tmp = makeTempDir();
        try {
            fs.writeFileSync(path.join(tmp, 'eng.traineddata'), '');
            assert.equal(ocr.hasLocalTraineddata('eng', { UAP_TESSDATA_DIR: tmp }), false);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await t.test('offline flag only accepts explicit truthy values', () => {
        for (const v of ['1', 'true', 'yes', 'on']) assert.equal(ocr.isOfflineMode({ UAP_OCR_OFFLINE: v }), true);
        for (const v of [undefined, '', '0', 'false', 'off']) assert.equal(ocr.isOfflineMode({ UAP_OCR_OFFLINE: v }), false);
    });
});
