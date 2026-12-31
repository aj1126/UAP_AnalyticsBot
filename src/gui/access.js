/**
 * Who may open the page, and which folder it may read.
 *
 * UAP_GUI_FOLDER    the one folder the page may read (default: the folder it is started from)
 * UAP_GUI_PASSWORD  the password for phone mode (--phone). With --make-password, a missing one
 *                   is made up for this run
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIN_PASSWORD_LENGTH = 8;
const MADE_PASSWORD_LENGTH = 12;
// Easy to type on a phone: no capitals, and none of 0 o 1 l i
const MADE_PASSWORD_LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';
const MAX_WRONG_PASSWORDS = 5;
const LOCK_MS = 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const THIS_PC = new Set(['127.0.0.1', 'localhost']);

function makePassword() {
    return Array.from({ length: MADE_PASSWORD_LENGTH },
        () => MADE_PASSWORD_LETTERS[crypto.randomInt(MADE_PASSWORD_LETTERS.length)]).join('');
}

/**
 * The path with links and short Windows names (UAPFIL~1) replaced by what they stand for.
 */
function realPath(target) {
    try {
        return fs.realpathSync.native(target);
    } catch (error) {
        if (error.code === 'ENOENT') throw error;
        // Some virtual drives on Windows do not answer the native call
        return fs.realpathSync(target);
    }
}

/**
 * Reads the settings, and throws when the page must not start.
 * @returns {{phone: boolean, password: string|null, madePassword: string|null, folder: string,
 *     folderAsSet: string, folderChosen: boolean}}
 */
function readAccess(args = process.argv.slice(2), env = process.env) {
    const phone = args.includes('--phone');
    const setPassword = env.UAP_GUI_PASSWORD || '';
    // Kept apart from a password that was set, because only this one may be shown
    const madePassword = phone && !setPassword && args.includes('--make-password') ? makePassword() : null;
    const password = madePassword || setPassword;
    // Ingestion workers get a copy of env, and they have no use for the password
    delete env.UAP_GUI_PASSWORD;

    if (phone && password.trim().length < MIN_PASSWORD_LENGTH) {
        throw new Error(`Phone mode needs a password: set UAP_GUI_PASSWORD to at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (phone && !env.UAP_GUI_FOLDER) {
        throw new Error('Phone mode needs a folder: set UAP_GUI_FOLDER to the one folder the page may read.');
    }

    const folder = path.resolve(env.UAP_GUI_FOLDER || process.cwd());
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`UAP_GUI_FOLDER is not a folder: ${folder}`);
    }
    return {
        phone,
        password: phone ? password : null,
        madePassword,
        folder: realPath(folder),
        folderAsSet: folder,
        folderChosen: Boolean(env.UAP_GUI_FOLDER)
    };
}

/**
 * Compares two full paths as text. pathLib is there so that tests can check Windows rules anywhere.
 */
function isInside(folder, target, pathLib = path) {
    const relative = pathLib.relative(folder, target);
    return relative !== '..' && !relative.startsWith(`..${pathLib.sep}`) && !pathLib.isAbsolute(relative);
}

/**
 * The same, for a path that may start with the folder's real name or with the name it was set by.
 */
function isInsideByName({ folder, folderAsSet }, target) {
    return isInside(folder, target) || isInside(folderAsSet, target);
}

/**
 * Turns a requested path into a real one inside the folder, and throws for any other path.
 */
function resolveInside(access, requested) {
    if (typeof requested === 'string') {
        const target = path.resolve(access.folder, requested);
        // As text first: a path to another drive or another PC is then never looked up at all
        if (isInsideByName(access, target)) {
            try {
                const real = realPath(target);
                if (isInside(access.folder, real)) return real;
            } catch {
                // Does not exist: same answer as for a path outside
            }
        }
    }
    const error = new Error(`This page can only read folders inside ${access.folder}`);
    error.status = 403;
    throw error;
}

function leadsInside(access, target) {
    try {
        resolveInside(access, target);
        return true;
    } catch {
        return false;
    }
}

function typedPassword(header = '') {
    const [scheme, encoded = ''] = header.split(' ');
    if (scheme.toLowerCase() !== 'basic') return '';
    const given = Buffer.from(encoded, 'base64').toString('utf8');
    return given.slice(given.indexOf(':') + 1);
}

function isSame(typed, password) {
    const [a, b] = [Buffer.from(typed), Buffer.from(password)];
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Address of a device -> { count: wrong passwords in a row, lockedUntil: time }
const wrongPasswords = new Map();

/**
 * Checks the password, and locks a device out for a minute after 5 wrong ones in a row.
 */
function refuseSignIn(headers, device, password) {
    const now = Date.now();
    const record = wrongPasswords.get(device) || { count: 0, lockedUntil: 0 };
    if (now < record.lockedUntil) {
        return {
            status: 429,
            message: 'Too many wrong passwords. Try again in a minute.',
            headers: { 'Retry-After': String(Math.ceil((record.lockedUntil - now) / 1000)) }
        };
    }

    const typed = typedPassword(headers.authorization);
    if (typed && isSame(typed, password)) {
        wrongPasswords.delete(device);
        return null;
    }
    // Browsers ask without a password first, so that is not a wrong one
    if (typed) {
        record.count++;
        if (record.count === MAX_WRONG_PASSWORDS) {
            record.count = 0;
            record.lockedUntil = now + LOCK_MS;
        }
        wrongPasswords.set(device, record);
    }
    return {
        status: 401,
        message: 'Password needed',
        headers: { 'WWW-Authenticate': 'Basic realm="UAP AnalyticsBot", charset="UTF-8"' }
    };
}

/**
 * Checks a request before any route sees it.
 * @returns {{status: number, message: string, headers?: Object}|null} null when it may go on
 */
function refuseRequest({ headers, socket }, { password }) {
    const host = headers.host || '';
    if (password !== null) {
        const refusal = refuseSignIn(headers, socket.remoteAddress, password);
        if (refusal) return refusal;
    } else if (!THIS_PC.has(host.replace(/:\d+$/, '').toLowerCase())) {
        // Another website can point its own name at 127.0.0.1
        return { status: 403, message: 'Open this page at 127.0.0.1' };
    }
    if (headers.origin && headers.origin.replace(/^https?:\/\//, '') !== host) {
        return { status: 403, message: 'Requests from other websites are refused' };
    }
    if (Number(headers['content-length']) > MAX_BODY_BYTES) {
        return { status: 413, message: 'Request too large' };
    }
    return null;
}

module.exports = {
    MAX_BODY_BYTES,
    readAccess,
    isInside,
    isInsideByName,
    resolveInside,
    leadsInside,
    refuseRequest
};
