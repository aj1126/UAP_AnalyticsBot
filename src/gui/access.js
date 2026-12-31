/**
 * Who may open the page, and which folder it may read.
 *
 * UAP_GUI_FOLDER    the one folder the page may read (default: the folder it is started from)
 * UAP_GUI_PASSWORD  the password for phone mode (--phone)
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIN_PASSWORD_LENGTH = 8;
const THIS_PC = new Set(['127.0.0.1', 'localhost']);

/**
 * Reads the settings, and throws when the page must not start.
 * @returns {{phone: boolean, password: string|null, folder: string, folderChosen: boolean}}
 */
function readAccess(args = process.argv.slice(2), env = process.env) {
    const phone = args.includes('--phone');
    const password = env.UAP_GUI_PASSWORD || '';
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
        folder: fs.realpathSync(folder),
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
 * Turns a requested path into a real one inside the folder, and throws for any other path.
 */
function resolveInside(folder, requested) {
    if (typeof requested === 'string') {
        const target = path.resolve(folder, requested);
        // As text first: a path to another drive or another PC is then never looked up at all
        if (isInside(folder, target)) {
            try {
                const real = fs.realpathSync(target);
                if (isInside(folder, real)) return real;
            } catch {
                // Does not exist: same answer as for a path outside
            }
        }
    }
    const error = new Error(`This page can only read folders inside ${folder}`);
    error.status = 403;
    throw error;
}

function leadsInside(folder, target) {
    try {
        resolveInside(folder, target);
        return true;
    } catch {
        return false;
    }
}

function hasPassword(header = '', password) {
    const [scheme, encoded = ''] = header.split(' ');
    if (scheme.toLowerCase() !== 'basic') return false;
    const given = Buffer.from(encoded, 'base64').toString('utf8');
    const typed = Buffer.from(given.slice(given.indexOf(':') + 1));
    const right = Buffer.from(password);
    return typed.length === right.length && crypto.timingSafeEqual(typed, right);
}

/**
 * Checks a request before any route sees it.
 * @returns {{status: number, message: string, headers?: Object}|null} null when it may go on
 */
function refuseRequest(headers, { password }) {
    const host = headers.host || '';
    if (password !== null) {
        if (!hasPassword(headers.authorization, password)) {
            return {
                status: 401,
                message: 'Password needed',
                headers: { 'WWW-Authenticate': 'Basic realm="UAP AnalyticsBot", charset="UTF-8"' }
            };
        }
    } else if (!THIS_PC.has(host.replace(/:\d+$/, '').toLowerCase())) {
        // Another website can point its own name at 127.0.0.1
        return { status: 403, message: 'Open this page at 127.0.0.1' };
    }
    if (headers.origin && headers.origin.replace(/^https?:\/\//, '') !== host) {
        return { status: 403, message: 'Requests from other websites are refused' };
    }
    return null;
}

module.exports = { readAccess, isInside, resolveInside, leadsInside, refuseRequest };
