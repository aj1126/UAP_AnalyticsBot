/**
 * Domain-Driven Design (DDD) - Presentation/GUI Bounded Context
 * Application Entrypoint: HTTP Server
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exec } = require('child_process');

const { generateAnalyticsReport } = require('../pipeline');
const { ingestDirectory } = require('../ingestion/file-ingestion');
const { analyzeFiles } = require('../analytics/analyzer');
const { buildDescriptiveAnalytics } = require('../analytics/descriptive');
const { buildDiagnosticAnalytics } = require('../analytics/diagnostic');
const { buildPredictiveAnalytics } = require('../analytics/predictive');
const { buildPrescriptiveAnalytics } = require('../analytics/prescriptive');
const db = require('../telemetry/db');
const datapoolDb = require('../datapools/datapool-db');
const {
    MAX_BODY_BYTES,
    readAccess,
    isInsideByName,
    resolveInside,
    leadsInside,
    refuseRequest
} = require('./access');

let access;
try {
    access = readAccess();
} catch (error) {
    if (require.main !== module) throw error;
    console.error(`\nThe page did not start. ${error.message}\n`);
    process.exitCode = 1;
    return;
}

// Ensure database tables are initialized
try {
    db.initDb();
} catch (e) {
    // Non-blocking fallback for environment scenarios
}
try {
    datapoolDb.initDb();
} catch (e) {
    // Non-blocking fallback for environment scenarios
}

// ==========================================
// 1. Domain & Application Services
// ==========================================

/**
 * Application Service: Handles file system navigation
 */
class FolderExplorerService {
    static browse(targetPath) {
        let current = resolveInside(access, targetPath || access.folder);

        const stat = fs.statSync(current);
        if (!stat.isDirectory()) {
            current = path.dirname(current);
        }

        const entries = fs.readdirSync(current, { withFileTypes: true });
        const directories = [];
        const files = [];

        for (const entry of entries) {
            // Filter out hidden folders/files
            if (entry.name.startsWith('.')) continue;

            if (entry.isDirectory()) {
                directories.push(entry.name);
            } else if (entry.isFile()) {
                files.push(entry.name);
            }
        }

        // Sort names alphabetically
        directories.sort();
        files.sort();

        return {
            currentPath: current,
            parentPath: current === access.folder ? null : path.dirname(current),
            directories,
            files
        };
    }
}

// Files that are links are read only if they stay inside the chosen folder
const ingestOptions = { followLink: (linkPath) => leadsInside(access, linkPath) };

/**
 * Application Service: Coordinates Report Generation
 */
class ReportCoordinator {
    static async generate(folderPath) {
        return await generateAnalyticsReport(resolveInside(access, folderPath), ingestOptions);
    }
}

/**
 * Application Service: Saved snapshots hold file text, so those from other folders stay hidden
 */
class SnapshotService {
    static listIngestions() {
        return datapoolDb.getIngestionsList()
            .filter((ingestion) => isInsideByName(access, ingestion.source_directory));
    }

    static listDataPools() {
        const visible = new Set(this.listIngestions().map((ingestion) => ingestion.id));
        return datapoolDb.getDataPoolsList().map((pool) => ({
            ...pool,
            ingestions: pool.ingestions.filter((ingestion) => visible.has(ingestion.id))
        }));
    }

    static filesInPool(poolId) {
        return datapoolDb.getFilesInPool(poolId)
            .filter((file) => file.filePath && isInsideByName(access, file.filePath));
    }
}

/**
 * Domain Repository Service: Fetches metrics and event records from persistent store
 */
class TelemetryRepository {
    static getOverview() {
        const database = db.getDatabase();
        let summary = null;
        let events = [];
        let alerts = [];

        try {
            summary = db.getMetricsSummary() || null;
        } catch (e) {
            // Fallback
        }

        try {
            const eventsStmt = database.prepare("SELECT id, event_type, created_at, parsed_metrics FROM telemetry_events ORDER BY id DESC LIMIT 50");
            events = eventsStmt.all() || [];
        } catch (e) {
            // Fallback
        }

        try {
            const alertsStmt = database.prepare("SELECT id, type, message, created_at FROM alerts ORDER BY id DESC LIMIT 50");
            alerts = alertsStmt.all() || [];
        } catch (e) {
            // Fallback
        }

        return {
            summary,
            events,
            alerts
        };
    }
}

// ==========================================
// 2. HTTP Server Infrastructure (Controller)
// ==========================================

const PORT = process.env.PORT || 3000;

function refuse(res, { status, message, headers }) {
    res.writeHead(status, { 'Content-Type': 'text/plain', ...headers });
    res.end(message);
}

/**
 * Collects a request body and hands it on as text. The rest of a too large one is thrown away.
 */
function readBody(req, res, onBody) {
    let chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
        if (size > MAX_BODY_BYTES) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            chunks = [];
            refuse(res, { status: 413, message: 'Request too large' });
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', () => {
        if (size <= MAX_BODY_BYTES) onBody(Buffer.concat(chunks).toString('utf8'));
    });
}

const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Two ways to say that no website may show this page in a frame: older and newer browsers
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");

    const refusal = refuseRequest(req, access);
    if (refusal) {
        refuse(res, refusal);
        return;
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
    } catch {
        refuse(res, { status: 400, message: 'Not a web address' });
        return;
    }
    const pathname = parsedUrl.pathname;

    // Route: HTML Entry Point
    if (pathname === '/' && req.method === 'GET') {
        const indexPath = path.join(__dirname, 'index.html');
        fs.readFile(indexPath, 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Error loading dashboard index.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(html);
        });
        return;
    }

    // Route: API Folder Browse
    if (pathname === '/api/browse' && req.method === 'GET') {
        try {
            const queryPath = parsedUrl.searchParams.get('path');
            const data = FolderExplorerService.browse(queryPath);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        } catch (err) {
            res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API Analyze Path
    if (pathname === '/api/analyze' && req.method === 'POST') {
        readBody(req, res, async (body) => {
            try {
                const payload = JSON.parse(body);
                const report = await ReportCoordinator.generate(payload.path);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(report));
            } catch (err) {
                res.writeHead(err.status || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // Route: API Telemetry Overview
    if (pathname === '/api/telemetry' && req.method === 'GET') {
        try {
            const overview = TelemetryRepository.getOverview();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(overview));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API List Ingestions
    if (pathname === '/api/ingestions' && req.method === 'GET') {
        try {
            const list = SnapshotService.listIngestions();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(list));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API Create Ingestion (Ingest folder & Save snapshot)
    if (pathname === '/api/ingestions' && req.method === 'POST') {
        readBody(req, res, async (body) => {
            try {
                const payload = JSON.parse(body);
                if (!payload.name || !payload.path) {
                    throw new Error("Missing 'name' or 'path' in request body.");
                }
                const ingestionResult = await ingestDirectory(resolveInside(access, payload.path), ingestOptions);
                const ingestionId = datapoolDb.saveIngestion(payload.name, ingestionResult.sourceDirectory, ingestionResult.files);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, id: ingestionId }));
            } catch (err) {
                res.writeHead(err.status || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // Route: API Delete Ingestion
    if (pathname.startsWith('/api/ingestions/') && req.method === 'DELETE') {
        try {
            const id = pathname.split('/').pop();
            if (!SnapshotService.listIngestions().some((ingestion) => String(ingestion.id) === id)) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'No such snapshot' }));
                return;
            }
            datapoolDb.deleteIngestion(id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API List Data Pools
    if (pathname === '/api/datapools' && req.method === 'GET') {
        try {
            const list = SnapshotService.listDataPools();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(list));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API Create Data Pool
    if (pathname === '/api/datapools' && req.method === 'POST') {
        readBody(req, res, async (body) => {
            try {
                const payload = JSON.parse(body);
                if (!payload.name) {
                    throw new Error("Missing 'name' in request body.");
                }
                const poolId = datapoolDb.createDataPool(payload.name, payload.description);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, id: poolId }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // Route: API Delete Data Pool
    if (pathname.startsWith('/api/datapools/') && req.method === 'DELETE' && !pathname.includes('/ingestions') && !pathname.includes('/analyze')) {
        try {
            const id = pathname.split('/').pop();
            datapoolDb.deleteDataPool(id);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API Link Ingestion to Data Pool
    if (pathname.startsWith('/api/datapools/') && pathname.endsWith('/ingestions') && req.method === 'POST') {
        const poolId = pathname.split('/')[3];
        readBody(req, res, async (body) => {
            try {
                const payload = JSON.parse(body);
                if (!payload.ingestionId) {
                    throw new Error("Missing 'ingestionId' in request body.");
                }
                datapoolDb.linkIngestionToPool(poolId, payload.ingestionId);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } catch (err) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    // Route: API Unlink Ingestion from Data Pool
    if (pathname.startsWith('/api/datapools/') && pathname.includes('/ingestions/') && req.method === 'DELETE') {
        try {
            const parts = pathname.split('/');
            const poolId = parts[3];
            const ingestionId = parts.pop();
            datapoolDb.unlinkIngestionFromPool(poolId, ingestionId);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Route: API Analyze Data Pool
    if (pathname.startsWith('/api/datapools/') && pathname.endsWith('/analyze') && req.method === 'GET') {
        try {
            const poolId = pathname.split('/')[3];
            const files = SnapshotService.filesInPool(poolId);
            if (files.length === 0) {
                throw new Error("No files linked in this data pool. Link at least one saved ingestion containing files first.");
            }
            const analyzedFiles = analyzeFiles(files);
            const descriptive = buildDescriptiveAnalytics(analyzedFiles);
            const report = {
                sourceDirectory: `Data Pool: ${poolId}`,
                descriptive,
                diagnostic: buildDiagnosticAnalytics(analyzedFiles),
                predictive: buildPredictiveAnalytics(analyzedFiles),
                prescriptive: buildPrescriptiveAnalytics(analyzedFiles, descriptive)
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(report));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
        }
        return;
    }

    // Default 404 Route
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
});

// Start listening if executed directly
if (require.main === module) {
    server.listen(PORT, access.phone ? '0.0.0.0' : '127.0.0.1', () => {
        console.log(`====================================================`);
        console.log(`🚀 UAP AnalyticsBot Dashboard online: http://127.0.0.1:${PORT}`);
        console.log(`📁 Folder it can read: ${access.folder}${access.folderChosen ? '' : ' (set UAP_GUI_FOLDER to choose another)'}`);
        if (access.phone) {
            const addresses = Object.values(os.networkInterfaces()).flat()
                .filter((entry) => entry.family === 'IPv4' && !entry.internal);
            for (const { address } of addresses) {
                console.log(`📱 On your phone: http://${address}:${PORT}`);
            }
            if (access.madePassword) {
                process.stdout.write(`🔑 Password for this run: ${access.madePassword}\n`);
            }
            console.log(`⚠️ Not encrypted: use it on your home Wi-Fi only.`);
        }
        console.log(`====================================================`);

        // Automatically launch browser on Windows when not in testing mode
        if (process.env.NODE_ENV !== 'test') {
            setTimeout(() => {
                try {
                    exec(`start http://127.0.0.1:${PORT}`);
                } catch (e) {
                    // Fail silently if browser cannot be launched
                }
            }, 1000);
        }
    });
}

module.exports = server;
