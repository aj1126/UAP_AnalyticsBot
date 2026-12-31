const { fork } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const CACHE_FILE = '.analytics_cache.json';
// 2: scanned PDFs are read past page 1, so what version 1 stored for them is incomplete
const CACHE_SCHEMA_VERSION = 2;
const DEFAULT_WORKER_MEMORY_MB = 1024;

// Caps the JavaScript heap of each worker. Image and WebAssembly buffers live outside
// that heap; the worker keeps those small by handling one PDF page at a time.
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

// followLink(path) decides about entries that are links; without it every link is followed
async function walkFiles(dir, fileList = [], followLink = () => true) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'data_exports' && entry.name !== '.git') {
                await walkFiles(fullPath, fileList, followLink);
            }
        } else if (!entry.isSymbolicLink() || followLink(fullPath)) {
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
    const allFilePaths = await walkFiles(sourceDirectory, [], options.followLink);
    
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

    const actualWorkers = Math.min(numWorkers, pathsToProcess.length);
    let currentIndex = 0;

    await new Promise((resolve) => {
        let completedWorkers = 0;

        for (let i = 0; i < actualWorkers; i++) startWorker();

        // A process per worker, not a thread: on Node 24 a thread can run past its heap limit
        // or take the whole app down with it. A process that hits its limit ends alone.
        function startWorker() {
            const memoryMb = getWorkerMemoryMb();
            const worker = fork(path.join(__dirname, 'worker.js'), {
                // Last in NODE_OPTIONS, so it wins over a limit that is already there
                env: {
                    ...process.env,
                    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --max-old-space-size=${memoryMb}`.trim()
                },
                serialization: 'advanced',
                windowsHide: true
            });
            let currentTask = null;
            let stopped = false;

            const onStop = (reason) => {
                if (stopped) return;
                stopped = true;
                if (currentTask) {
                    process.stderr.write(`\n⚠️ Worker stopped, file not read (${currentTask.filePath}): ${reason}\n`);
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
            };

            worker.on('message', (msg) => {
                if (msg.success && msg.fileData) {
                    finalFiles.push(msg.fileData);
                    // Something in the file was not read: read it again next time
                    if (msg.cacheable !== false) {
                        cache[msg.filePath] = {
                            fingerprint: msg.fingerprint,
                            data: msg.fileData
                        };
                    }
                }
                currentTask = assignNextTask(worker);
            });

            // Also fires when a task cannot be sent because the worker just stopped; its
            // 'exit' follows then. Without a pid it never started and there is no 'exit'.
            worker.on('error', (error) => {
                if (worker.pid === undefined) onStop(error.message);
            });

            worker.on('exit', (code, signal) => {
                // Node aborts when the heap is full: SIGABRT, or exit code 134 on Windows
                const aborted = signal === 'SIGABRT' || code === 134;
                onStop(aborted
                    ? `out of memory (memory limit ${memoryMb} MB) or a crash`
                    : `exit code ${code ?? signal}`);
            });

            currentTask = assignNextTask(worker);
        }

        function assignNextTask(worker) {
            if (currentIndex >= pathsToProcess.length) {
                // The worker ends itself once the channel is closed
                worker.disconnect();
                return null;
            }
            const task = pathsToProcess[currentIndex++];
            worker.send({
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