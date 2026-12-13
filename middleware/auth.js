const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = '7d';
const ACCESS_TOKEN_COOKIE_NAME = 'cm_access_token';
const ACCESS_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAINTENANCE_TOKEN_EXPIRES_IN = '10m';
const MAINTENANCE_TOKEN_TTL_MS = 10 * 60 * 1000;

if (!JWT_SECRET) {
    throw new Error('缺少 JWT_SECRET 环境变量，服务拒绝启动');
}

const generateToken = (user, options = {}) => {
    const authSource = options?.authSource === 'campus_sso' ? 'campus_sso' : 'local';
    return jwt.sign(
        { type: 'access', id: user.id, username: user.username, role: user.role, authSource },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
    );
};

const generateMaintenanceToken = (userId, options = {}) => {
    const payload = {
        type: 'maintenance',
        userId: Number(userId)
    };
    if (options.testSessionId) {
        payload.testSessionId = String(options.testSessionId);
    }
    return jwt.sign(
        payload,
        JWT_SECRET,
        { expiresIn: MAINTENANCE_TOKEN_EXPIRES_IN }
    );
};

const verifyToken = (token) => {
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        return decoded?.type === 'access' ? decoded : null;
    } catch (err) {
        return null;
    }
};

const verifyMaintenanceToken = (token) => {
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        return decoded?.type === 'maintenance' ? decoded : null;
    } catch (err) {
        return null;
    }
};

const sendAccessAuthError = (res, error) => {
    return res
        .status(401)
        .set('X-Auth-Error', 'access-required')
        .json({
            error,
            code: 'AUTH_REQUIRED'
        });
};

const parseCookies = (cookieHeader) => {
    if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) {
        return {};
    }

    return cookieHeader
        .split(';')
        .map((segment) => segment.trim())
        .filter(Boolean)
        .reduce((cookies, segment) => {
            const separatorIndex = segment.indexOf('=');
            if (separatorIndex <= 0) return cookies;

            const key = segment.slice(0, separatorIndex).trim();
            const rawValue = segment.slice(separatorIndex + 1).trim();

            if (!key) return cookies;

            try {
                cookies[key] = decodeURIComponent(rawValue);
            } catch (_) {
                cookies[key] = rawValue;
            }
            return cookies;
        }, {});
};

const getAccessTokenFromRequest = (req) => {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        return authHeader.split(' ')[1];
    }

    const cookies = parseCookies(req.headers.cookie);
    return cookies[ACCESS_TOKEN_COOKIE_NAME] || null;
};

const normalizeAuthUser = (user) => {
    if (!user) return null;

    const normalizedId = Number(user.id);
    if (!Number.isFinite(normalizedId)) return null;

    const role = user.role === 'admin' || user.role === 'user'
        ? user.role
        : null;
    if (!role) return null;

    return {
        id: normalizedId,
        username: typeof user.username === 'string' ? user.username : '',
        email: typeof user.email === 'string' ? user.email : null,
        role,
        created_at: user.created_at || null
    };
};

const createAuthMiddleware = ({ findUserById }) => {
    if (typeof findUserById !== 'function') {
        throw new TypeError('createAuthMiddleware 需要提供 findUserById');
    }

    return (req, res, next) => {
        const token = getAccessTokenFromRequest(req);

        if (!token) {
            return sendAccessAuthError(res, '未授权，请先登录');
        }

        const decoded = verifyToken(token);

        if (!decoded) {
            return sendAccessAuthError(res, 'Token无效或已过期');
        }

        const user = normalizeAuthUser(findUserById(decoded.id));
        if (!user) {
            return sendAccessAuthError(res, '账户不存在或已失效，请重新登录');
        }

        req.authToken = decoded;
        req.authSource = decoded.authSource === 'campus_sso' ? 'campus_sso' : 'local';
        req.user = user;
        next();
    };
};

const adminMiddleware = (req, res, next) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ error: '需要管理员权限' });
    }
    next();
};

const userMiddleware = (req, res, next) => {
    if (req.user.role !== 'user') {
        return res.status(403).json({ error: '普通用户页面不允许管理员访问' });
    }
    next();
};

module.exports = {
    generateToken,
    generateMaintenanceToken,
    verifyToken,
    verifyMaintenanceToken,
    createAuthMiddleware,
    ACCESS_TOKEN_COOKIE_NAME,
    ACCESS_TOKEN_TTL_MS,
    adminMiddleware,
    userMiddleware,
    MAINTENANCE_TOKEN_TTL_MS
};
