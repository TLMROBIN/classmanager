(function () {
    const FORBIDDEN_UI_IDENTIFIER_REGEX = /\b(window|document|globalThis|fetch|XMLHttpRequest|WebSocket|localStorage|sessionStorage|eval|Function|AsyncFunction|GeneratorFunction|importScripts|process|require|Reflect|Proxy|constructor|__proto__|prototype)\b/;
    const EXTERNAL_URL_REGEX = /https?:\/\//i;
    const REGEX_BEFORE_KEYWORDS = new Set([
        'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in',
        'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do'
    ]);
    const REGEX_BEFORE_SINGLE_CHARS = new Set([
        '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>'
    ]);

    const stripCommentsAndStrings = (code) => {
        const src = String(code || '');
        let out = '';
        let i = 0;
        const len = src.length;
        const templateBraceStack = [];
        let expectRegex = true;

        const readRegex = () => {
            i += 1;
            let inClass = false;
            while (i < len) {
                const c = src[i];
                if (c === '\n' || c === '\r') break;
                if (c === '\\' && i + 1 < len && src[i + 1] !== '\n' && src[i + 1] !== '\r') {
                    i += 2;
                    continue;
                }
                if (c === '[' && !inClass) {
                    inClass = true;
                    i += 1;
                    continue;
                }
                if (c === ']' && inClass) {
                    inClass = false;
                    i += 1;
                    continue;
                }
                if (c === '/' && !inClass) {
                    i += 1;
                    while (i < len && /[a-zA-Z]/.test(src[i])) i += 1;
                    break;
                }
                i += 1;
            }
            out += ' ';
            expectRegex = false;
        };

        const readQuoted = (quote) => {
            out += quote;
            i += 1;
            while (i < len) {
                const c = src[i];
                if (c === '\\' && i + 1 < len) {
                    out += '  ';
                    i += 2;
                    continue;
                }
                if (c === quote) {
                    out += quote;
                    i += 1;
                    expectRegex = false;
                    return;
                }
                out += c === '\n' ? '\n' : ' ';
                i += 1;
            }
            expectRegex = false;
        };

        const continueTemplate = () => {
            while (i < len) {
                const c = src[i];
                if (c === '\\' && i + 1 < len) {
                    out += '  ';
                    i += 2;
                    continue;
                }
                if (c === '$' && src[i + 1] === '{') {
                    out += '${';
                    i += 2;
                    templateBraceStack.push(1);
                    expectRegex = true;
                    return;
                }
                if (c === '`') {
                    out += '`';
                    i += 1;
                    expectRegex = false;
                    return;
                }
                out += c === '\n' ? '\n' : ' ';
                i += 1;
            }
            expectRegex = false;
        };

        while (i < len) {
            const ch = src[i];
            const next = src[i + 1];

            if (ch === '/' && next === '/') {
                out += '  ';
                i += 2;
                while (i < len && src[i] !== '\n') {
                    out += ' ';
                    i += 1;
                }
                continue;
            }
            if (ch === '/' && next === '*') {
                out += '  ';
                i += 2;
                while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
                    out += src[i] === '\n' ? '\n' : ' ';
                    i += 1;
                }
                if (i < len) {
                    out += '  ';
                    i += 2;
                }
                continue;
            }
            if (ch === '/' && expectRegex) {
                readRegex();
                continue;
            }
            if (ch === "'" || ch === '"') {
                readQuoted(ch);
                continue;
            }
            if (ch === '`') {
                out += '`';
                i += 1;
                continueTemplate();
                continue;
            }
            if (templateBraceStack.length > 0) {
                if (ch === '{') {
                    templateBraceStack[templateBraceStack.length - 1] += 1;
                } else if (ch === '}') {
                    templateBraceStack[templateBraceStack.length - 1] -= 1;
                    if (templateBraceStack[templateBraceStack.length - 1] === 0) {
                        templateBraceStack.pop();
                        out += '}';
                        i += 1;
                        continueTemplate();
                        continue;
                    }
                }
            }
            if (/[A-Za-z_$]/.test(ch)) {
                const start = i;
                i += 1;
                while (i < len && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
                const word = src.slice(start, i);
                out += word;
                expectRegex = REGEX_BEFORE_KEYWORDS.has(word);
                continue;
            }
            if (/[0-9]/.test(ch)) {
                const start = i;
                i += 1;
                while (i < len && /[0-9A-Za-z_.]/.test(src[i])) i += 1;
                out += src.slice(start, i);
                expectRegex = false;
                continue;
            }
            if (/\s/.test(ch)) {
                out += ch;
                i += 1;
                continue;
            }
            if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
                out += ch + next;
                i += 2;
                expectRegex = false;
                continue;
            }
            if (REGEX_BEFORE_SINGLE_CHARS.has(ch)) {
                expectRegex = true;
            } else if (ch === ')' || ch === ']' || ch === '}') {
                expectRegex = false;
            }
            out += ch;
            i += 1;
        }
        return out;
    };

    const compiledSlotCache = new Map();
    const MAX_CACHE_ENTRIES = 100;

    const validateUiCodeSecurity = (uiCode) => {
        const raw = typeof uiCode === 'string' ? uiCode : '';
        if (EXTERNAL_URL_REGEX.test(raw)) {
            return '插件前端代码严禁包含 http:// 或 https:// 外网链接';
        }
        const stripped = stripCommentsAndStrings(raw);
        const match = stripped.match(FORBIDDEN_UI_IDENTIFIER_REGEX);
        if (match) {
            return `插件前端代码包含受限全局标识符: ${match[1]}`;
        }
        return null;
    };

    /**
     * Compile plugin uiCode with shadowed browser globals and extract exports.slots.
     */
    const compilePluginUiSlots = (uiCode) => {
        const src = typeof uiCode === 'string' ? uiCode : '';
        if (!src.trim()) {
            return { ok: true, slots: {}, error: null };
        }

        if (compiledSlotCache.has(src)) {
            return compiledSlotCache.get(src);
        }

        const securityError = validateUiCodeSecurity(src);
        if (securityError) {
            return { ok: false, slots: {}, error: securityError };
        }

        try {
            // Pre-check standalone syntax so uiCode cannot break out of the inner strict wrapper.
            new Function(src);

            const outerFactory = new Function(
                'exports',
                'module',
                'window',
                'document',
                'globalThis',
                'fetch',
                'XMLHttpRequest',
                'WebSocket',
                'localStorage',
                'sessionStorage',
                'eval',
                'Function',
                'return function(exports, module) {\n"use strict";\n' + src + '\n};'
            );
            const innerFn = outerFactory(
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined
            );
            const exportsObj = {};
            const moduleObj = { exports: exportsObj };
            innerFn.call(
                Object.create(null),
                exportsObj,
                moduleObj
            );

            const exported = moduleObj.exports !== exportsObj ? moduleObj.exports : exportsObj;
            const rawSlots = exported && typeof exported === 'object' && exported.slots && typeof exported.slots === 'object'
                ? exported.slots
                : {};

            const slots = {};
            const keys = Object.keys(rawSlots);
            for (let idx = 0; idx < keys.length; idx += 1) {
                const k = keys[idx];
                if (typeof rawSlots[k] === 'function') {
                    slots[k] = rawSlots[k];
                }
            }

            const result = { ok: true, slots, error: null };
            if (compiledSlotCache.size >= MAX_CACHE_ENTRIES) {
                const firstKey = compiledSlotCache.keys().next().value;
                if (firstKey !== undefined) compiledSlotCache.delete(firstKey);
            }
            compiledSlotCache.set(src, result);
            return result;
        } catch (err) {
            return {
                ok: false,
                slots: {},
                error: err && err.message ? String(err.message) : '插件前端视图编译失败'
            };
        }
    };

    const renderDegradedCard = ({ createEl, pluginName, slotName, message, onRetry }) => {
        if (typeof createEl !== 'function') return null;
        return createEl(
            'div',
            {
                className: 'rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-900 space-y-2'
            },
            createEl(
                'div',
                { className: 'flex items-center justify-between gap-2' },
                createEl(
                    'div',
                    { className: 'text-sm font-semibold' },
                    `插件「${pluginName || '未知插件'}」视图安全降级`
                ),
                slotName ? createEl(
                    'span',
                    { className: 'text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-800' },
                    String(slotName)
                ) : null
            ),
            createEl(
                'div',
                { className: 'text-xs text-amber-800 leading-relaxed' },
                message || '插件渲染异常，已自动隔离，主页面运行不受影响。'
            ),
            typeof onRetry === 'function' ? createEl(
                'button',
                {
                    type: 'button',
                    onClick: onRetry,
                    className: 'min-h-[36px] px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-xs font-medium text-amber-800 hover:bg-amber-100'
                },
                '重试渲染'
            ) : null
        );
    };

    const createErrorBoundaryClass = (ReactRef) => {
        if (!ReactRef || typeof ReactRef.Component !== 'function') return null;

        class PluginSlotErrorBoundary extends ReactRef.Component {
            constructor(props) {
                super(props);
                this.state = { hasError: false, errorMessage: '' };
                this.handleRetry = this.handleRetry.bind(this);
            }

            static getDerivedStateFromError(error) {
                return {
                    hasError: true,
                    errorMessage: error && error.message ? String(error.message) : '未知渲染错误'
                };
            }

            componentDidCatch(error, info) {
                if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                    console.warn('[PluginUiRuntime] 捕获到插件插槽渲染异常:', this.props.pluginName, this.props.slotName, error, info);
                }
            }

            componentDidUpdate(prevProps) {
                if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
                    this.setState({ hasError: false, errorMessage: '' });
                }
            }

            handleRetry() {
                this.setState({ hasError: false, errorMessage: '' });
            }

            render() {
                const createEl = this.props.createEl || ReactRef.createElement;
                if (this.state.hasError) {
                    return renderDegradedCard({
                        createEl,
                        pluginName: this.props.pluginName,
                        slotName: this.props.slotName,
                        message: `渲染异常已隔离: ${this.state.errorMessage}`,
                        onRetry: this.handleRetry
                    });
                }
                return this.props.children;
            }
        }

        return PluginSlotErrorBoundary;
    };

    const boundaryCache = new WeakMap();
    const getErrorBoundaryForReact = (ReactRef) => {
        if (!ReactRef || typeof ReactRef.Component !== 'function') return null;
        if (boundaryCache.has(ReactRef)) return boundaryCache.get(ReactRef);
        const Cls = createErrorBoundaryClass(ReactRef);
        if (Cls) boundaryCache.set(ReactRef, Cls);
        return Cls;
    };

    const DefaultReact = typeof React !== 'undefined' ? React : null;
    const DefaultBoundary = createErrorBoundaryClass(DefaultReact);

    const PluginSlotInner = ({ slotFn, api }) => {
        const rendered = slotFn(api);
        return rendered === undefined ? null : rendered;
    };

    /**
     * Safely render a plugin UI slot inside an isolated API sandbox and React ErrorBoundary.
     */
    const renderPluginSlot = ({
        h,
        React: ReactArg,
        plugin,
        slotName,
        data,
        config,
        viewer,
        callAction,
        fallback = null
    } = {}) => {
        const ReactRef = ReactArg || (typeof React !== 'undefined' ? React : (typeof window !== 'undefined' ? window.React : null));
        const createEl = h || (ReactRef && ReactRef.createElement);
        if (typeof createEl !== 'function') return fallback;

        const pluginName = (plugin && (plugin.name || plugin.pluginId)) || '自定义插件';
        const pluginId = (plugin && plugin.pluginId) || 'plugin';
        const uiCode = plugin && typeof plugin.uiCode === 'string' ? plugin.uiCode : '';

        const compiled = compilePluginUiSlots(uiCode);
        if (!compiled.ok) {
            return renderDegradedCard({
                createEl,
                pluginName,
                slotName,
                message: compiled.error
            });
        }

        const slotFn = compiled.slots && typeof compiled.slots[slotName] === 'function'
            ? compiled.slots[slotName]
            : null;
        if (!slotFn) {
            return fallback;
        }

        const safeViewer = viewer && typeof viewer === 'object'
            ? Object.freeze({ ...viewer })
            : Object.freeze({});
        const safeConfig = config !== undefined
            ? config
            : (plugin && plugin.config !== undefined ? plugin.config : {});
        const safeCallAction = typeof callAction === 'function'
            ? (actionName, payload) => callAction(actionName, payload)
            : () => Promise.reject(new Error('当前上下文不支持动作调用'));

        const api = Object.freeze({
            h: createEl,
            callAction: safeCallAction,
            viewer: safeViewer,
            config: safeConfig,
            data: data !== undefined ? data : null
        });

        const Boundary = getErrorBoundaryForReact(ReactRef);
        if (Boundary) {
            const resetKey = `${pluginId}:${plugin && plugin.version ? plugin.version : ''}:${slotName}`;
            return createEl(
                Boundary,
                {
                    key: resetKey,
                    resetKey,
                    pluginName,
                    slotName,
                    createEl
                },
                createEl(PluginSlotInner, { slotFn, api })
            );
        }

        try {
            const rendered = slotFn(api);
            return rendered === undefined ? null : rendered;
        } catch (err) {
            return renderDegradedCard({
                createEl,
                pluginName,
                slotName,
                message: `渲染异常已隔离: ${err && err.message ? String(err.message) : '未知渲染错误'}`
            });
        }
    };

    const exportedRuntime = {
        compilePluginUiSlots,
        PluginSlotErrorBoundary: DefaultBoundary,
        renderPluginSlot,
        renderSlot: renderPluginSlot
    };

    if (typeof window !== 'undefined') {
        window.ClassManagerPluginUiRuntime = exportedRuntime;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = exportedRuntime;
    }
})();
