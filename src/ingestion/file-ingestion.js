const { Worker } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const CACHE_FILE = '.analytics_cache.json';
const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_WORKER_MEMORY_MB = 1024;

// Caps the JavaScript heap of each worker thread. Image and WebAssembly buffers live
// outside that heap; the worker keeps those small by handling one PDF page at a time.
function getWorkerMemoryMb(env = process.env) {
    const value = Number(env.UAP_WORKER_MEMORY_MB);
    return Number.isInteger(value) && value > 0 ? value : DEFAULT_WORKER_MEMORY_MB;
}

async function loadCache() {
    try {
        const cachePath = path.join(process.cwd(), CACHE_FILE);
        const data = await fs.readFile(cachePath, 'utf-8');
        const parsed = JSON.parse(data);
        if (
            parsed &&
            parsed.version === CACHE_SCHEMA_VERSION &&
            parsed.entries &&
            typeof parsed.entries === 'object' &&
            !Array.isArray(parsed.entries)
        ) {
            return parsed.entries;
        }
        return Object.create(null);
    } catch {
        return Object.create(null);
    }
}

async function saveCache(entries) {
    try {
        const cachePath = path.join(process.cwd(), CACHE_FILE);
        const payload = {
            version: CACHE_SCHEMA_VERSION,
            entries
        };
        await fs.writeFile(cachePath, JSON.stringify(payload, null, 2), 'utf-8');
    } catch {
        // Fallback silently if the directory is read-only
    }
}

async function walkFiles(dir, fileList = []) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'data_exports' && entry.name !== '.git') {
                await walkFiles(fullPath, fileList);
            }
        } else {
            const ext = path.extname(entry.name).toLowerCase();
            if (entry.name.endsWith('.en.txt')) {
                // Exclude translation sidecar files from primary document walk
                continue;
            }
            if (['.txt', '.md', '.pdf', '.png', '.jpg', '.jpeg', '.mp4'].includes(ext)) {
                fileList.push(fullPath);
            }
        }
    }
    return fileList;
}

async function ingestDirectory(sourceDirectory, options = {}) {
    const numWorkers = options.workers || 1;
    const cachePath = path.join(process.cwd(), CACHE_FILE);
    if (options.clearCache) {
        try {
            await fs.unlink(cachePath);
        } catch {}
    }

    const cache = await loadCache();
    const allFilePaths = await walkFiles(sourceDirectory);
    
    const pathsToProcess = [];
    const finalFiles = [];
    const visitedPaths = new Set();

    for (const filePath of allFilePaths) {
        visitedPaths.add(filePath);
        const stat = await fs.stat(filePath);
        const fingerprint = crypto
            .createHash('md5')
            .update(`${filePath}:${stat.mtimeMs}:${stat.size}`)
            .digest('hex');

        if (cache[filePath] && cache[filePath].fingerprint === fingerprint) {
            finalFiles.push(cache[filePath].data);
        } else {
            pathsToProcess.push({ filePath, fingerprint });
        }
    }

    // Evict stale cache keys scoped to this sourceDirectory
    for (const key of Object.keys(cache)) {
        if (
            (key === sourceDirectory || key.startsWith(sourceDirectory + path.sep)) &&
            !visitedPaths.has(key)
        ) {
            delete cache[key];
        }
    }

    if (pathsToProcess.length === 0) {
        await saveCache(cache);
        return { sourceDirectory, files: finalFiles };
    }

    if (pathsToProcess.some(({ filePath }) => path.extname(filePath).toLowerCase() === '.pdf')) {
        // pdf-parse loads a native canvas addon. On Windows the process crashes when the
        // last thread using it exits, so the main thread keeps it loaded.
        try {
            require('pdf-parse');
        } catch {
            // The worker reports the load error for each PDF
        }
    }

    const actualWorkers = Math.min(numWorkers, pathsToProcess.length);
    let currentIndex = 0;

    await new Promise((resolve) => {
        let completedWorkers = 0;

        for (let i = 0; i < actualWorkers; i++) startWorker();

        function startWorker() {
            const worker = new Worker(path.join(__dirname, 'worker.js'), {
                resourceLimits: { maxOldGenerationSizeMb: getWorkerMemoryMb() }
            });
            let currentTask = null;
            let stopReason = null;

            worker.on('message', (msg) => {
                if (msg.success && msg.fileData) {
                    finalFiles.push(msg.fileData);
                    // OCR skipped for missing language data: read the file again next time
                    if (msg.cacheable !== false) {
                        cache[msg.filePath] = {
                            fingerprint: msg.fingerprint,
                            data: msg.fileData
                        };
                    }
                }
                currentTask = assignNextTask(worker);
            });

            worker.on('error', (error) => {
                stopReason = error?.message || error;
            });

            worker.on('exit', (code) => {
                if (currentTask) {
                    process.stderr.write(`\n⚠️ Worker stopped, file not read (${currentTask.filePath}): ${stopReason || `exit code ${code}`}\n`);
                    if (currentIndex < pathsToProcess.length) {
                        // A new worker takes the files that are left
                        startWorker();
                        return;
                    }
                }
                completedWorkers++;
                if (completedWorkers === actualWorkers) {
                    resolve();
                }
            });

            currentTask = assignNextTask(worker);
        }

        function assignNextTask(worker) {
            if (currentIndex >= pathsToProcess.length) {
                // Defer termination to avoid re-entrancy segfaults
                setImmediate(() => {
                    worker.terminate();
                });
                return null;
            }
            const task = pathsToProcess[currentIndex++];
            worker.postMessage({
                filePath: task.filePath,
                fingerprint: task.fingerprint,
                rootDirectory: sourceDirectory,
                translate: options.translate !== undefined ? options.translate : true,
                dryRunTranslation: options.dryRunTranslation || false,
                sidecarDir: options.sidecarDir
            });
            return task;
        }
    });

    await saveCache(cache);
    return { sourceDirectory, files: finalFiles };
}

module.exports = {
    ingestDirectory
};