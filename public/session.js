(function () {
    const toUrl = (p) => (typeof window.__cmUrl__ === 'function' ? window.__cmUrl__(p) : p);
    const LOGIN_URL = toUrl('/login.html');
    const ADMIN_URL = toUrl('/admin.html');
    const USER_HOME_URL = toUrl('/');
    const ACTIVE_CLASS_STORAGE_KEY = 'cm_active_class_id';

    let currentUser = null;
    let currentAuthSource = 'local';
    let serverRuntime = null;

    const safeRemoveItem = (storage, key) => {
        try {
            storage.removeItem(key);
        } catch (_) {
            // ignore storage access errors
        }
    };

    const clearAuthArtifacts = () => {
        currentUser = null;
        currentAuthSource = 'local';
        serverRuntime = null;
        safeRemoveItem(localStorage, 'token');
        safeRemoveItem(localStorage, 'user');
        safeRemoveItem(localStorage, 'cm_battle_snapshots_v1');
        safeRemoveItem(localStorage, ACTIVE_CLASS_STORAGE_KEY);
        safeRemoveItem(sessionStorage, 'maintenance_token');
        safeRemoveItem(sessionStorage, 'maintenance_token_expires_at');
    };

    const clearUserPrivateCaches = () => {
        clearAuthArtifacts();
        safeRemoveItem(localStorage, 'class_manager_snapshots');
        safeRemoveItem(localStorage, 'class_manager_snapshot_last_date');
    };

    const redirectByRole = (user) => {
        window.location.replace(user && user.role === 'admin' ? ADMIN_URL : USER_HOME_URL);
    };

    const parseJsonResponse = async (res) => {
        const text = await res.text();
        if (!text) {
            return { data: null, text: '' };
        }

        try {
            return { data: JSON.parse(text), text };
        } catch (_) {
            return { data: null, text };
        }
    };

    const verifySession = async () => {
        const res = await fetch('/api/auth/verify', {
            cache: 'no-store',
            headers: { Accept: 'application/json' }
        });
        const { data } = await parseJsonResponse(res);

        if (res.ok && data && data.success && data.user) {
            currentUser = data.user;
            currentAuthSource = data.authSource === 'campus_sso' ? 'campus_sso' : 'local';
            serverRuntime = data.runtime && typeof data.runtime === 'object' ? data.runtime : null;
            safeRemoveItem(localStorage, 'token');
            safeRemoveItem(localStorage, 'user');
            return currentUser;
        }

        currentUser = null;
        currentAuthSource = 'local';
        serverRuntime = null;

        if (res.status === 401 || res.status === 404) {
            clearAuthArtifacts();
            return null;
        }

        const error = new Error(data && data.error ? data.error : '无法验证登录状态');
        error.status = res.status;
        throw error;
    };

    window.__getAuthHeaders__ = function () {
        return {};
    };

    window.__getActiveClassId__ = function () {
        try {
            const raw = localStorage.getItem(ACTIVE_CLASS_STORAGE_KEY);
            return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
        } catch (_) {
            return '';
        }
    };

    window.__setActiveClassId__ = function (classId) {
        try {
            const clean = typeof classId === 'string'
                ? classId.trim()
                : (classId != null ? String(classId).trim() : '');
            if (clean) {
                localStorage.setItem(ACTIVE_CLASS_STORAGE_KEY, clean);
            } else {
                localStorage.removeItem(ACTIVE_CLASS_STORAGE_KEY);
            }
            return clean;
        } catch (_) {
            return '';
        }
    };

    window.__getActiveClassHeaders__ = function () {
        const classId = window.__getActiveClassId__();
        return classId ? { 'X-Class-Id': classId } : {};
    };

    window.__getCurrentUser__ = function () {
        return currentUser;
    };

    window.__getServerRuntime__ = function () {
        return serverRuntime;
    };

    window.__getAuthSource__ = function () {
        return currentAuthSource;
    };

    window.__isAdmin__ = function () {
        return currentUser && currentUser.role === 'admin';
    };

    window.__setCurrentUser__ = function (user) {
        currentUser = user || null;
        return currentUser;
    };

    window.__verifySession__ = verifySession;
    window.__resetUserPrivateCaches__ = clearUserPrivateCaches;
    window.__clearAuthAndRedirect__ = function () {
        try {
            sessionStorage.setItem('classmanager:auth-expired', String(Date.now()));
        } catch (_) {
            // The login page still works when storage is unavailable.
        }
        clearAuthArtifacts();
        window.location.replace(LOGIN_URL);
    };

    window.__handleAuthError__ = function (res) {
        const authErrorType = res && res.headers && typeof res.headers.get === 'function'
            ? res.headers.get('x-auth-error')
            : '';
        const requestUrl = res && typeof res.url === 'string' ? res.url : '';
        const isMaintenanceApi = requestUrl.includes('/api/maintenance/');

        if (res && res.status === 401 && (authErrorType === 'access-required' || !isMaintenanceApi)) {
            window.__clearAuthAndRedirect__();
            return true;
        }

        return false;
    };

    window.__logout__ = async function () {
        const wasCampusSso = currentAuthSource === 'campus_sso';
        try {
            await fetch('/api/auth/logout', {
                method: 'POST',
                headers: { Accept: 'application/json' }
            });
        } catch (error) {
            console.error('登出请求失败:', error);
        } finally {
            clearAuthArtifacts();
            window.location.replace(wasCampusSso ? toUrl('/login.html?campus_logout=1') : LOGIN_URL);
        }
    };

    window.__redirectByRole__ = redirectByRole;
})();
