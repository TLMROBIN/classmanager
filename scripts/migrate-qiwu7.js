#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { makePlan, asOfMillis, isObject, sha256 } = require('./qiwu7-migration/plan');
const { migrate, resolveTarget } = require('./qiwu7-migration/database');

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const HELP = 'node scripts/migrate-qiwu7.js (--state <path> | --source-dir <dir>) --target-db <path> '
    + '--as-of <ISO+08:00> [--study <path>] [--users <path>] [--resolutions <path>] '
    + '[--class-name <name>] [--teacher-username <account>] [--mode new-class] '
    + '[--dry-run | --apply | --verify-only]';

function fail(code) {
    throw Object.assign(new Error(), { code });
}

function readJson(file, fallback) {
    if (!file) return fallback;
    const fd = fs.openSync(file, 'r');
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) fail('INVALID_INPUT_FILE');
        try {
            return JSON.parse(fs.readFileSync(fd, 'utf8'));
        } catch {
            fail('INVALID_INPUT_JSON');
        }
    } finally {
        fs.closeSync(fd);
    }
}

function readIdentities(file) {
    if (!file) return {};
    const input = readJson(file);
    if (!isObject(input?.users)) fail('INVALID_USERS_DIRECTORY');
    return Object.fromEntries(Object.entries(input.users).map(([account, row]) => {
        if (!isObject(row) || !['teacher', 'personal', 'classroom'].includes(row.role)) fail('INVALID_SOURCE_IDENTITY');
        return [sha256(account), { role: row.role, sid: typeof row.sid === 'string' ? row.sid : null,
            mustChange: row.mustChange === true }];
    }));
}

async function main() {
    const { values: args } = parseArgs({
        options: {
            state: { type: 'string' }, 'source-dir': { type: 'string' }, study: { type: 'string' },
            users: { type: 'string' }, resolutions: { type: 'string' }, 'target-db': { type: 'string' },
            'as-of': { type: 'string' }, 'class-name': { type: 'string' }, 'teacher-username': { type: 'string' },
            mode: { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
            'verify-only': { type: 'boolean' }, help: { type: 'boolean' }
        }
    });
    if (args.help) return console.log(HELP);
    if (Boolean(args.state) === Boolean(args['source-dir']) || !args['target-db']
        || (args.mode && args.mode !== 'new-class') || [args['dry-run'], args.apply, args['verify-only']].filter(Boolean).length > 1) {
        fail('INVALID_ARGUMENTS');
    }
    const asOf = asOfMillis(args['as-of']);
    const teacherUsername = args['teacher-username'] ?? 'qiwu7_migration';
    if (!Number.isFinite(asOf) || !/^[a-zA-Z0-9._-]{3,48}$/.test(teacherUsername)) fail('INVALID_ARGUMENTS');
    const target = resolveTarget(args['target-db']);
    const sourceDir = args['source-dir'] && fs.realpathSync(args['source-dir']);
    const optionalInput = (option, name) => {
        const candidate = sourceDir && path.join(sourceDir, name);
        return args[option] || (candidate && fs.existsSync(candidate) ? candidate : null);
    };
    const rawState = readJson(args.state || path.join(sourceDir, 'state.json'));
    const study = readJson(optionalInput('study', 'study.json'), {});
    const users = readIdentities(optionalInput('users', 'users.json'));
    const resolutions = readJson(args.resolutions, {});
    if (!isObject(study) || !isObject(resolutions)) fail('INVALID_INPUT_JSON');
    const className = args['class-name'] ?? rawState?.master?.settings?.className ?? 'qiwu7 迁移班';
    if (typeof className !== 'string' || !className.trim() || className.length > 80) fail('INVALID_ARGUMENTS');
    const mode = args.apply ? 'apply' : args['verify-only'] ? 'verify-only' : 'dry-run';
    const teacherPassword = mode === 'apply' ? process.env.CLASSMANAGER_IMPORT_TEACHER_PASSWORD : null;
    if (teacherPassword != null && (teacherPassword.length < 12 || Buffer.byteLength(teacherPassword) > 72)) {
        fail('INVALID_LOCAL_TEACHER_PASSWORD');
    }
    const plan = makePlan({ rawState, study, users, resolutions, asOf, className: className.trim(), teacherUsername });
    const result = await migrate({ target, mode, plan, teacherPassword });
    console.log(JSON.stringify(result));
    if (result.outcome === 'blocked') process.exitCode = 2;
}

process.umask(0o077);
main().catch((error) => {
    const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'IMPORT_ERROR';
    console.log(JSON.stringify({ outcome: 'blocked', code }));
    process.exitCode = 2;
});
