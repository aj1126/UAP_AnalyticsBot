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
const OCR_DATA_UNAVAILABLE = 'OCR_DATA_UNAVAILABLE';

// The file was not read because of the setup, not because of its content, so the
// caller must not remember the result as final.
function dataUnavailable(message) {
    return Object.assign(new Error(message), { code: OCR_DATA_UNAVAILABLE });
}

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
 * Options for tesseract.recognize() / createWorker(). Online it creates the folder.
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
            throw dataUnavailable(
                `OCR offline mode: ${lang}.traineddata not found in ${dir}. ` +
                'Run one OCR job online once, or copy the file there, or point UAP_TESSDATA_DIR at its folder.'
            );
        }
        // Cache hit is expected; if the cache read fails, read the same local file
        // (uncompressed) rather than falling back to the CDN.
        options.langPath = dir;
        options.gzip = false;
        // By default tesseract.js deletes a cached file it cannot initialize from, to
        // download it again. Offline that would only lose the user's copy.
        options.cacheMethod = 'readOnly';
    } else {
        // tesseract.js does not create the folder: without it every OCR job would
        // download the data again, without a message.
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch (error) {
            throw dataUnavailable(`OCR data folder ${dir} cannot be created: ${error.message}`);
        }
    }

    return options;
}

/**
 * Starts one OCR worker for any number of images: read(image) returns the text of an
 * image (path or buffer), close() ends the worker.
 *
 * tesseract.recognize() never settles when the language data cannot be loaded or
 * initialized: tesseract.js reports that only through errorHandler. So the worker
 * is created here, and such a failure becomes an OCR_DATA_UNAVAILABLE error.
 */
async function openOcr(lang = DEFAULT_LANG, env = process.env) {
    const options = getOcrOptions(lang, env);
    const { createWorker, OEM } = require('tesseract.js');
    const worker = await new Promise((resolve, reject) => {
        const fail = (reason) => reject(dataUnavailable(
            `OCR could not start with ${lang}.traineddata (folder ${options.cachePath}): ${reason?.message || reason}`
        ));
        createWorker(lang, OEM.LSTM_ONLY, { ...options, errorHandler: fail }).then(resolve, fail);
    });
    return {
        read: async (image) => (await worker.recognize(image))?.data?.text || '',
        close: () => worker.terminate(),
    };
}

module.exports = {
    DEFAULT_LANG,
    OCR_DATA_UNAVAILABLE,
    REPO_ROOT,
    getTessdataDir,
    isOfflineMode,
    getTraineddataPath,
    hasLocalTraineddata,
    getOcrOptions,
    openOcr,
};
