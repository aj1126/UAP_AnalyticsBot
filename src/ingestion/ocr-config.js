// src/ingestion/ocr-config.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Resolves where Tesseract language data lives and builds the options passed to
 * tesseract.js, so OCR does not depend on the process working directory.
 *
 * tesseract.js caches `<lang>.traineddata` at `${cachePath || '.'}`. Without an
 * explicit cachePath that is the cwd, so a run started outside the repo root
 * re-downloads the model from the jsDelivr CDN and hangs on an offline machine.
 *
 * Environment:
 *   UAP_TESSDATA_DIR  Folder holding eng.traineddata (default: repository root,
 *                     where tesseract.js has already been caching it).
 *   UAP_OCR_OFFLINE   "1" or "true": never touch the network. Missing language
 *                     data becomes an immediate error instead of a CDN fetch.
 */

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_LANG = 'eng';

function isTruthy(value) {
    return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function getTessdataDir(env = process.env) {
    const override = env.UAP_TESSDATA_DIR;
    return override && override.trim() ? path.resolve(override.trim()) : REPO_ROOT;
}

function isOfflineMode(env = process.env) {
    return isTruthy(env.UAP_OCR_OFFLINE);
}

function getTraineddataPath(lang = DEFAULT_LANG, env = process.env) {
    return path.join(getTessdataDir(env), `${lang}.traineddata`);
}

function hasLocalTraineddata(lang = DEFAULT_LANG, env = process.env) {
    try {
        return fs.statSync(getTraineddataPath(lang, env)).size > 0;
    } catch {
        return false;
    }
}

/**
 * Options for tesseract.recognize() / createWorker().
 * Throws in offline mode when the language data is missing, so callers fail
 * fast with a readable message instead of waiting on a network timeout.
 */
function getOcrOptions(lang = DEFAULT_LANG, env = process.env) {
    const dir = getTessdataDir(env);
    const options = {
        cachePath: dir,
        logger: () => {},
    };

    if (isOfflineMode(env)) {
        if (!hasLocalTraineddata(lang, env)) {
            throw new Error(
                `OCR offline mode: ${lang}.traineddata not found in ${dir}. ` +
                'Run one OCR job online once, or copy the file there, or point UAP_TESSDATA_DIR at its folder.'
            );
        }
        // Cache hit is expected; if the cache read fails, read the same local file
        // (uncompressed) rather than falling back to the CDN.
        options.langPath = dir;
        options.gzip = false;
    }

    return options;
}

module.exports = {
    DEFAULT_LANG,
    REPO_ROOT,
    getTessdataDir,
    isOfflineMode,
    getTraineddataPath,
    hasLocalTraineddata,
    getOcrOptions,
};
