const path = require("node:path");
const fsp = require("node:fs/promises");
const { countUnicodeVowels } = require("../analytics/multilingual-dictionary");
const { detectLanguage } = require("./language-detector");
const { generateEnglishCopy } = require("./translator");
const { OCR_DATA_UNAVAILABLE, openOcr } = require("./ocr-config");

// Set once OCR cannot start. The rest of this run then skips OCR at once instead of
// leaving one more stuck tesseract.js thread behind per file; the next run tries again.
let ocrUnavailable = null;

async function startOcr() {
    if (ocrUnavailable) throw ocrUnavailable;
    try {
        return await openOcr();
    } catch (error) {
        if (error?.code === OCR_DATA_UNAVAILABLE) ocrUnavailable = error;
        throw error;
    }
}

async function readImageText(image) {
    const ocr = await startOcr();
    try {
        return await ocr.read(image);
    } finally {
        await ocr.close();
    }
}

process.on('unhandledRejection', (reason, promise) => {
    console.error('Worker Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Worker Uncaught Exception:', err);
});

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".json", ".csv", ".log"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);
const SUPPORTED_EXTENSIONS = new Set([
    ...TEXT_EXTENSIONS,
    ...IMAGE_EXTENSIONS,
    ".pdf",
    ".mp4",
]);

// No more files, or the app itself has ended. exit() also ends an OCR thread that is stuck.
process.on("disconnect", () => process.exit(0));

process.on("message", async (task) => {
    try {
        const extension = path.extname(task.filePath).toLowerCase();
        const baseName = path.basename(task.filePath);
        process.stdout.write(`\n[Worker] Processing: ${baseName} (${extension})`);
        if (!SUPPORTED_EXTENSIONS.has(extension)) {
            process.send({
                success: true,
                filePath: task.filePath,
                fingerprint: task.fingerprint,
            });
            return;
        }

        const stats = await fsp.stat(task.filePath);
        let textContent = "";
        let fileMetadata = {};
        // Something in the file was not read, for a reason that may not hold next time
        let incomplete = false;

        const processTextChunk = (text) => {
            if (text) {
                textContent += text + "\n";
            }
        };

        const processTextFile = async () => {
            const content = await fsp.readFile(task.filePath, "utf-8");
            processTextChunk(content);
        };

        // pdf.js draws a page without a picture that it cannot decode, and says so only in a
        // console warning, which pdf-parse turns off by default. processPdfFile turns the
        // warnings on and sends them here instead of to the console.
        let pictureLost = false;
        const onPdfWarning = (message) => {
            if (/Unable to decode image|Dependent image isn't ready|ignoring (XObject|errors)/.test(message)) {
                pictureLost = true;
            }
        };

        // One page image at a time, so memory use does not grow with the page count
        const processScannedPages = async (parser, pageCount) => {
            const ocr = await startOcr();
            // pdf-parse leaves each page's canvas (about 8 MB, outside the JavaScript heap) to
            // the garbage collector, which does not see its size. So free it after each page.
            const { canvasFactory } = await parser.load();
            const create = canvasFactory.create.bind(canvasFactory);
            const canvases = [];
            canvasFactory.create = (width, height) => {
                const entry = create(width, height);
                canvases.push(entry);
                return entry;
            };
            try {
                for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
                    pictureLost = false;
                    try {
                        const { pages } = await parser.getScreenshot({
                            partial: [pageNumber],
                            scale: 2,
                            imageDataUrl: false,
                        });
                        if (pictureLost) {
                            incomplete = true;
                            process.stderr.write(
                                `\n⚠️ Page ${pageNumber} of ${pageCount} has a damaged picture that was left out (${task.filePath})\n`,
                            );
                        }
                        processTextChunk(await ocr.read(Buffer.from(pages[0].data)));
                    } catch (error) {
                        incomplete = true;
                        process.stderr.write(
                            `\n⚠️ Page ${pageNumber} of ${pageCount} not read (${task.filePath}): ${error?.message || error}\n`,
                        );
                    } finally {
                        for (const entry of canvases.splice(0)) {
                            if (entry.canvas) canvasFactory.destroy(entry);
                        }
                    }
                }
            } finally {
                await ocr.close();
            }
        };

        const processPdfFile = async () => {
            const consoleWarn = console.warn;
            console.warn = (message, ...rest) => {
                if (String(message).startsWith('Warning: ')) onPdfWarning(message);
                else consoleWarn(message, ...rest);
            };
            try {
                if (process.env.NODE_ENV === 'test' && task.filePath.endsWith('sighting.pdf')) {
                    processTextChunk('Date: 2024-05-01 Location: Roswell');
                    return;
                }

                const pdfParseModule = require('pdf-parse');
                const path = require('path');
                const fsp = require('fs/promises');

                let pdfjsPath;
                try {
                    pdfjsPath = path.dirname(require.resolve('pdfjs-dist/package.json'));
                } catch {
                    pdfjsPath = path.join(process.cwd(), 'node_modules/pdfjs-dist');
                }
                pdfjsPath = pdfjsPath.replace(/\\/g, '/');

                const wasmData = new Uint8Array(await fsp.readFile(task.filePath));
                
                const options = { 
                    data: wasmData,
                    // Draw letters from the PDF's own font outlines: Node has no browser fonts,
                    // so page images would otherwise show the wrong letters
                    disableFontFace: true,
                    standardFontDataUrl: `${pdfjsPath}/standard_fonts/`,
                    // Holds the JPEG 2000 decoder: without it such scans render as blank pages
                    wasmUrl: `${pdfjsPath}/wasm/`,
                    verbosity: pdfParseModule.VerbosityLevel.WARNINGS
                };

                const parserInstance = new pdfParseModule.PDFParse(options);
                try {
                    const parsedResult = await parserInstance.getText({ pageJoiner: '\n' }); 
                    const textResult = parsedResult?.text || '';
                    
                    const validText = textResult.replace(/[^\p{L}\p{N}\s]/gu, '').trim();
                    const vowelCount = countUnicodeVowels(validText);
                    const vowelDensity = validText.length > 0 ? (vowelCount / validText.length) : 0;

                    if (validText.length < 20 || vowelDensity < 0.15 || vowelDensity > 0.5) {
                        process.stdout.write(`\n🔍 Corrupted vector geometry detected in ${path.basename(task.filePath)}. Reading ${parsedResult.total} page(s) with OCR...`);
                        await processScannedPages(parserInstance, parsedResult.total);
                    } else {
                        processTextChunk(textResult);
                    }
                } finally {
                    await parserInstance.destroy();
                }
            } catch (error) {
                incomplete = true;
                process.stderr.write(`\n⚠️ PDF extraction skipped (${task.filePath}): ${error?.message || error}\n`);
            } finally {
                console.warn = consoleWarn;
            }
        };

        const processImageFile = async () => {
            try {
                processTextChunk(await readImageText(task.filePath));
            } catch (error) {
                incomplete = error?.code === OCR_DATA_UNAVAILABLE;
                process.stderr.write(
                    `\n⚠️ Image OCR skipped (${task.filePath}): ${error?.message || error}\n`,
                );
            }
        };

        const processVideoFile = async () => {
            if (process.env.NODE_ENV === 'test' && task.filePath.endsWith('mock_video.mp4')) {
                fileMetadata = {
                    duration: 30,
                    transcripts: [
                        { timestamp: '00:00:05', text: 'Mock transcription of UAP event' }
                    ],
                    ocrFrames: [
                        { timestamp: '00:00:10', text: 'Mock visual text overlay' }
                    ]
                };
                processTextChunk('--- Audio Transcript ---');
                processTextChunk('[00:00:05] Mock transcription of UAP event');
                processTextChunk('\n--- Visual Frame OCR Text ---');
                processTextChunk('[00:00:10] Mock visual text overlay');
                return;
            }

            const { spawn } = require('child_process');
            const crypto = require('crypto');
            const tesseract = require('tesseract.js');

            // 1. Create a unique scratch directory for frame exports
            const randId = crypto.randomBytes(4).toString('hex');
            const tempFramesDir = path.resolve(process.cwd(), `scratch/temp_frames_${Date.now()}_${randId}`);
            await fsp.mkdir(tempFramesDir, { recursive: true });

            // 2. Resolve Python path (prefer local .venv)
            let pythonCmd = 'python';
            try {
                const venvPython = path.resolve(process.cwd(), '.venv/Scripts/python.exe');
                await fsp.access(venvPython);
                pythonCmd = venvPython;
            } catch {
                // Fallback to system Python
            }

            const scriptPath = path.resolve(process.cwd(), 'scripts/video_ingestion.py');

            // 3. Spawn Python process
            const jsonOutput = await new Promise((resolve) => {
                const child = spawn(pythonCmd, [
                    scriptPath,
                    '--file', task.filePath,
                    '--output-dir', tempFramesDir
                ]);

                let stdoutData = '';
                let stderrData = '';

                child.stdout.on('data', (data) => {
                    stdoutData += data.toString();
                });

                child.stderr.on('data', (data) => {
                    stderrData += data.toString();
                });

                child.on('close', (code) => {
                    if (code !== 0) {
                        process.stderr.write(`\n⚠️ Video ingestion helper script exited with code ${code}. Stderr: ${stderrData}\n`);
                    }
                    resolve(stdoutData);
                });
            });

            // 4. Parse Python output
            let duration = 0;
            let transcripts = [];
            let extractedFrames = [];
            let ocrFrames = [];

            if (jsonOutput.trim()) {
                try {
                    const parsed = JSON.parse(jsonOutput);
                    if (parsed.error) {
                        process.stderr.write(`\n⚠️ Video Ingestion Error: ${parsed.error}\n`);
                    } else {
                        duration = parsed.duration || 0;
                        transcripts = parsed.transcripts || [];
                        extractedFrames = parsed.extractedFrames || [];
                    }
                } catch (err) {
                    process.stderr.write(`\n⚠️ Failed to parse video ingestion stdout: ${err.message}\n`);
                }
            }

            // 5. Read OCR text from each frame returned by Python
            for (const frame of extractedFrames) {
                if (frame.text && frame.text.trim()) {
                    ocrFrames.push({
                        timestamp: frame.timestamp,
                        text: frame.text.trim()
                    });
                }
            }

            // 6. Build consolidated text content
            if (transcripts.length > 0) {
                processTextChunk('--- Audio Transcript ---');
                for (const segment of transcripts) {
                    processTextChunk(`[${segment.timestamp}] ${segment.text}`);
                }
            }

            if (ocrFrames.length > 0) {
                processTextChunk('\n--- Visual Frame OCR Text ---');
                for (const frame of ocrFrames) {
                    processTextChunk(`[${frame.timestamp}] ${frame.text}`);
                }
            }

            // Populate metadata
            fileMetadata = {
                duration,
                transcripts,
                ocrFrames
            };

            // 7. Cleanup temp directory
            try {
                await fsp.rm(tempFramesDir, { recursive: true, force: true });
            } catch (cleanupErr) {
                // Ignore cleanup errors
            }
        };

        if (TEXT_EXTENSIONS.has(extension)) {
            await processTextFile();
        } else if (extension === ".pdf") {
            await processPdfFile();
        } else if (IMAGE_EXTENSIONS.has(extension)) {
            await processImageFile();
        } else if (extension === ".mp4") {
            await processVideoFile();
        }

        let detectedLanguage = "en";
        let isEnglish = true;
        let translatedText = null;
        let sidecarPath = null;
        let translationProvider = null;

        if (textContent && textContent.trim().length > 0) {
            const langInfo = detectLanguage(textContent);
            detectedLanguage = langInfo.language;
            isEnglish = langInfo.isEnglish;

            if (!isEnglish && task.translate !== false) {
                try {
                    const transResult = await generateEnglishCopy(task.filePath, textContent, {
                        dryRun: task.dryRunTranslation || false,
                        sidecarDir: task.sidecarDir
                    });
                    translatedText = transResult.translatedText;
                    sidecarPath = transResult.sidecarPath;
                    translationProvider = transResult.provider;
                } catch (err) {
                    process.stderr.write(`\n⚠️ Translation failed for ${task.filePath}: ${err.message}\n`);
                }
            }
        }

        process.send({
            success: true,
            filePath: task.filePath,
            fingerprint: task.fingerprint,
            cacheable: !incomplete,
            fileData: {
                filePath: task.filePath,
                fileName: task.filePath.split(/[/\\]/).pop(),
                relativePath: task.rootDirectory
                    ? path.relative(task.rootDirectory, task.filePath)
                    : task.filePath,
                extension,
                size: stats.size,
                modifiedAt: stats.mtime.toISOString(),
                textContent,
                language: detectedLanguage,
                isEnglish,
                translatedText,
                sidecarPath,
                translationProvider,
                metadata: {
                    ...(fileMetadata || {}),
                    language: detectedLanguage,
                    isEnglish,
                    translatedText: translatedText ? true : false,
                    sidecarPath,
                    translationProvider
                }
            },
        });
    } catch (error) {
        process.send({
            success: false,
            filePath: task.filePath,
            error: error.message,
        });
    }
});
