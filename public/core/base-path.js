(function () {
    const readMetaBasePath = () => {
        try {
            const meta = document.querySelector('meta[name="cm-base-path"]');
            const raw = meta ? String(meta.getAttribute('content') || '').trim() : '';
            if (!raw || raw === '/') return '';
            const normalized = (raw.startsWith('/') ? raw : `/${raw}`).replace(/\/+$/, '');
            return normalized === '/' ? '' : normalized;
        } catch (_) {
            return '';
        }
    };

    const basePath = readMetaBasePath();

    const toUrlWithBase = (rawPath) => {
        if (typeof rawPath !== 'string' || !rawPath) return rawPath;
        if (/^(?:https?:|data:|blob:|mailto:|tel:|#|\/\/)/i.test(rawPath)) {
            return rawPath;
        }
        if (!basePath) return rawPath;
        if (rawPath === '/') return `${basePath}/`;
        if (rawPath.startsWith('/')) {
            if (rawPath === basePath || rawPath.startsWith(`${basePath}/`)) {
                return rawPath;
            }
            return `${basePath}${rawPath}`;
        }
        return rawPath;
    };

    const toAssetUrlWithBase = (src) => {
        if (typeof src !== 'string' || !src) return src;
        if (/^(?:https?:|data:|blob:|\/\/)/i.test(src)) {
            return src;
        }
        const rootRel = `/${src.replace(/^\/+/, '')}`;
        return toUrlWithBase(rootRel);
    };

    window.__CM_BASE_PATH__ = basePath;
    window.__cmUrl__ = toUrlWithBase;
    window.__cmAssetUrl__ = toAssetUrlWithBase;

    if (basePath && typeof window.fetch === 'function') {
        const origFetch = window.fetch.bind(window);
        window.fetch = function (input, init) {
            if (typeof input === 'string' && input.startsWith('/') && !input.startsWith('//')) {
                return origFetch(toUrlWithBase(input), init);
            }
            return origFetch(input, init);
        };
    }

    if (basePath && typeof window.EventSource === 'function') {
        const OrigEventSource = window.EventSource;
        const WrappedEventSource = function (url, eventSourceInitDict) {
            const nextUrl = (typeof url === 'string' && url.startsWith('/') && !url.startsWith('//'))
                ? toUrlWithBase(url)
                : url;
            return new OrigEventSource(nextUrl, eventSourceInitDict);
        };
        WrappedEventSource.prototype = OrigEventSource.prototype;
        window.EventSource = WrappedEventSource;
    }
})();
