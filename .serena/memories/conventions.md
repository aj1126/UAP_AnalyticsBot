# Conventions & Architectural Invariants

## Worker Process Management
- **One process per worker**: `file-ingestion.js` starts `worker.js` with `child_process.fork`, not `worker_threads`. On Node 24 a thread's `resourceLimits` heap limit can be overrun or abort the whole app.
- **Teardown**: the parent calls `worker.disconnect()` when no files are left; the worker exits on `disconnect`. A worker that stops in the middle of a file is replaced.

## Ingestion & PDF/OCR Invariants
- **PDFParse Arguments**: Always instantiate `new PDFParse({ data: wasmData, disableFontFace: true, standardFontDataUrl, wasmUrl })` as a single consolidated options object.
- **Font Paths**: `standardFontDataUrl` and `wasmUrl` must use forward slashes (`/`) and end with a trailing `/`.
- **Offline OCR Assets**: Tesseract workers must load `eng.traineddata` from local workspace filesystem paths, never external CDNs.

## Database & Test Isolation
- **Test Database Isolation**: SQLite database layer must dynamically isolate tests by routing to `:memory:` or temporary test files when `process.env.NODE_ENV === 'test'`.
- **Mock vs Binary Extensions**: Use `.json` for mock fallback storage and `.db`/`.sqlite` exclusively for binary SQLite databases to avoid `ERR_SQLITE_ERROR`.
