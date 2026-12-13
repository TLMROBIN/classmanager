const SEGMENT_PREFIX_REGEX = /^(\/[A-Za-z0-9._-]+)+$/;

const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Normalize a configured base path (e.g. "/classmanager/ " -> "/classmanager", "/" -> "").
 * Rejects path traversal or characters outside safe URL path segments.
 */
const normalizeBasePath = (raw) => {
    if (typeof raw !== 'string') return '';
    let value = raw.trim();
    if (!value || value === '/') return '';
    if (!value.startsWith('/')) {
        value = `/${value}`;
    }
    value = value.replace(/\/+$/, '');
    if (!value || value === '/' || value.length > 64) return '';
    if (value.includes('..') || !SEGMENT_PREFIX_REGEX.test(value)) {
        return '';
    }
    return value;
};

const getConfiguredBasePath = () => normalizeBasePath(process.env.CLASSMANAGER_BASE_PATH || '');

const getRequestBasePath = (req) => {
    const configured = getConfiguredBasePath();
    if (configured) return configured;

    const rawHeader = req?.headers?.['x-forwarded-prefix'];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === 'string' && headerVal.trim()) {
        const first = headerVal.split(',')[0];
        return normalizeBasePath(first);
    }
    return '';
};

const withBasePath = (req, targetPath = '/') => {
    const base = getRequestBasePath(req);
    const cleanTarget = typeof targetPath === 'string' && targetPath.startsWith('/')
        ? targetPath
        : `/${String(targetPath || '')}`;

    if (!base) return cleanTarget;
    if (cleanTarget === '/') return `${base}/`;
    if (cleanTarget === base || cleanTarget.startsWith(`${base}/`)) {
        return cleanTarget;
    }
    return `${base}${cleanTarget}`;
};

const getCookiePath = (req, suffix = '') => {
    const base = getRequestBasePath(req);
    const cleanSuffix = typeof suffix === 'string' && suffix.startsWith('/') ? suffix : '';
    if (base || cleanSuffix) {
        return `${base}${cleanSuffix}`;
    }
    return '/';
};

const renderHtmlWithBasePath = (rawHtml, basePath) => {
    const html = typeof rawHtml === 'string' ? rawHtml : '';
    const cleanBase = normalizeBasePath(basePath);
    if (!cleanBase) return html;

    let out = html;
    if (!/<meta\s+name=["']cm-base-path["']/i.test(out)) {
        out = out.replace(
            /<head(\b[^>]*)>/i,
            (match) => `${match}\n    <meta name="cm-base-path" content="${cleanBase}">`
        );
    }

    const baseWithoutSlash = escapeRegex(cleanBase.slice(1));
    const attrRegex = new RegExp(
        `(\\b(?:href|src|action)\\s*=\\s*["'])\\/(?!\\/|(?:${baseWithoutSlash})(?:\\/|["']))`,
        'gi'
    );
    return out.replace(attrRegex, `$1${cleanBase}/`);
};

module.exports = {
    normalizeBasePath,
    getConfiguredBasePath,
    getRequestBasePath,
    withBasePath,
    getCookiePath,
    renderHtmlWithBasePath
};
