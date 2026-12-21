const crypto = require('crypto');
const express = require('express');
const {
    CONFIRM_TTL_MS,
    CAMPUS_CONFIRM_COOKIE_NAME,
    CampusSsoError,
    isCampusSsoAllowHttp,
    prepareCampusLogin,
    getPendingCampusLogin,
    consumeAndResolveCampusLogin
} = require('./campus-sso');
const { parseCookies } = require('./terminal-auth');
const { withBasePath, getCookiePath } = require('../utils/base-path');

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const CAMPUS_PAGE_CSP = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'none'"
].join('; ');

const sendCampusHtml = (res, bodyHtml, status = 200) => {
    res.status(status);
    res.set({
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': CAMPUS_PAGE_CSP,
        'Content-Type': 'text/html; charset=utf-8'
    });
    return res.send(
        '<!doctype html>'
        + '<html lang="zh-CN">'
        + '<head>'
        + '<meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>学校中控平台统一登录 · 班级管理系统</title>'
        + '<style>'
        + 'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#111827;}'
        + '.card{width:100%;max-width:440px;background:#ffffff;border:1px solid #e5e7eb;border-radius:16px;padding:28px;box-shadow:0 12px 32px rgba(15,23,42,0.08);}'
        + 'h1{margin:0 0 12px;font-size:20px;line-height:1.4;color:#111827;}'
        + 'p{margin:0 0 18px;font-size:15px;line-height:1.65;color:#374151;}'
        + '.role-tag{display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:#eff6ff;color:#1d4ed8;}'
        + 'button{width:100%;min-height:46px;border:0;border-radius:10px;background:#2563eb;color:#ffffff;font-size:15px;font-weight:600;cursor:pointer;}'
        + 'button:hover{background:#1d4ed8;}'
        + '.hint{margin-top:14px;margin-bottom:0;font-size:12px;color:#6b7280;}'
        + '</style>'
        + '</head>'
        + '<body><main class="card">'
        + '<h1>班级管理系统 · 中控身份确认</h1>'
        + bodyHtml
        + '</main></body></html>'
    );
};

/**
 * Register school control platform getTokenInfo two-step confirmation routes (/sso, /sso/confirm, /login).
 */
const registerCampusSsoRoutes = ({
    app,
    db,
    generateToken,
    setAccessAuthCookie,
    clearAccessAuthCookie,
    shouldUseSecureAuthCookie,
    studentTerminalAuth,
    ensureClassForUser
}) => {
    const {
        deviceFirewallForStudentPrivacy,
        setStudentAuthCookie,
        clearStudentAuthCookie,
        createStudentSession
    } = studentTerminalAuth;

    const confirmCookieOptions = (req, includeMaxAge = false) => ({
        httpOnly: true,
        sameSite: 'lax',
        secure: shouldUseSecureAuthCookie(req),
        path: getCookiePath(req, '/sso/confirm'),
        ...(includeMaxAge ? { maxAge: CONFIRM_TTL_MS } : {})
    });

    const isSandboxRequest = (req) => Boolean(
        req.headers['x-test-session'] || req.query?.testSession
    );

    const canAcceptCampusScheme = (req) => {
        const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        const isHttps = Boolean(req.secure || forwardedProto === 'https');
        return isHttps || isCampusSsoAllowHttp();
    };

    if (typeof deviceFirewallForStudentPrivacy === 'function') {
        app.use(['/sso', '/sso/confirm'], deviceFirewallForStudentPrivacy);
    }

    const handleCampusPrepare = async (req, res) => {
        if (isSandboxRequest(req)) {
            return sendCampusHtml(res, '<p>学校中控平台登录不支持测试沙盒模式，请切换正式模式后重试。</p>', 400);
        }
        if (!canAcceptCampusScheme(req)) {
            return sendCampusHtml(res, '<p>中控平台登录要求通过 HTTPS 接入，请联系管理员检查网关配置。</p>', 503);
        }
        if (req.headers['x-cm-campus-token'] === undefined
            && !Object.prototype.hasOwnProperty.call(req.query || {}, 'token')) {
            res.clearCookie(CAMPUS_CONFIRM_COOKIE_NAME, confirmCookieOptions(req, false));
            return sendCampusHtml(res, '<p>缺少中控登录票据，请从学校中控平台重新打开班级管理系统。</p>', 401);
        }

        const headerToken = typeof req.headers['x-cm-campus-token'] === 'string'
            ? req.headers['x-cm-campus-token'].trim()
            : '';
        const queryToken = typeof req.query?.token === 'string'
            ? req.query.token
            : '';
        const token = headerToken || queryToken;

        try {
            const { ticket } = await prepareCampusLogin(db, token, { nowMs: Date.now() });
            res.cookie(CAMPUS_CONFIRM_COOKIE_NAME, ticket, confirmCookieOptions(req, true));
            return res.redirect(303, withBasePath(req, '/sso/confirm'));
        } catch (err) {
            const errorParam = err instanceof CampusSsoError && err.status === 503 ? 'unavailable' : 'invalid';
            res.clearCookie(CAMPUS_CONFIRM_COOKIE_NAME, confirmCookieOptions(req, false));
            return res.redirect(303, withBasePath(req, `/sso/confirm?error=${errorParam}`));
        }
    };

    app.get('/sso', (req, res) => {
        void handleCampusPrepare(req, res);
    });

    app.get('/login', (req, res) => {
        const hasToken = req.headers['x-cm-campus-token'] !== undefined
            || Object.prototype.hasOwnProperty.call(req.query || {}, 'token');
        if (hasToken) {
            void handleCampusPrepare(req, res);
            return;
        }
        return res.redirect(302, withBasePath(req, '/login.html'));
    });

    app.get('/sso/confirm', (req, res) => {
        if (isSandboxRequest(req)) {
            return sendCampusHtml(res, '<p>学校中控平台登录不支持测试沙盒模式。</p>', 400);
        }
        if (!canAcceptCampusScheme(req)) {
            return sendCampusHtml(res, '<p>中控平台登录暂不可用，请从学校中控平台重新进入。</p>', 503);
        }

        if (req.query?.error === 'unavailable') {
            return sendCampusHtml(res, '<p>校园中台认证服务暂不可用，请稍后重试或从学校中控平台重新进入。</p>', 503);
        }

        const cookies = parseCookies(req.headers.cookie);
        const ticket = typeof cookies[CAMPUS_CONFIRM_COOKIE_NAME] === 'string'
            ? cookies[CAMPUS_CONFIRM_COOKIE_NAME]
            : '';
        const pending = (!req.query?.error && ticket) ? getPendingCampusLogin(db, ticket, Date.now()) : null;

        if (!pending) {
            return sendCampusHtml(res, '<p>身份未匹配或登录请求已失效，请从学校中控平台重新打开班级管理系统。</p>', 401);
        }

        const roleLabel = pending.role === 'teacher' ? '教师端' : '学生端';
        const formAction = withBasePath(req, '/sso/confirm');
        return sendCampusHtml(
            res,
            `<p>将以 <strong>${escapeHtml(pending.name)}</strong><span class="role-tag">${roleLabel}</span>的身份进入班级管理系统。</p>`
            + `<form method="post" action="${escapeHtml(formAction)}">`
            + `<input type="hidden" name="confirmation" value="${escapeHtml(ticket)}">`
            + '<button type="submit">确认并进入系统</button>'
            + '</form>'
            + '<p class="hint">进入后将自动跳转至对应用户端，无需手动切换身份。</p>',
            200
        );
    });

    app.post(
        '/sso/confirm',
        express.urlencoded({ extended: false, limit: '16kb' }),
        (req, res) => {
            if (isSandboxRequest(req)) {
                res.clearCookie(CAMPUS_CONFIRM_COOKIE_NAME, confirmCookieOptions(req, false));
                return sendCampusHtml(res, '<p>学校中控平台登录不支持测试沙盒模式。</p>', 400);
            }
            if (!canAcceptCampusScheme(req)) {
                res.clearCookie(CAMPUS_CONFIRM_COOKIE_NAME, confirmCookieOptions(req, false));
                return sendCampusHtml(res, '<p>中控平台登录暂不可用。</p>', 503);
            }

            const cookies = parseCookies(req.headers.cookie);
            const cookieTicket = typeof cookies[CAMPUS_CONFIRM_COOKIE_NAME] === 'string'
                ? cookies[CAMPUS_CONFIRM_COOKIE_NAME]
                : '';
            const formTicket = typeof req.body?.confirmation === 'string'
                ? req.body.confirmation
                : '';

            res.clearCookie(CAMPUS_CONFIRM_COOKIE_NAME, confirmCookieOptions(req, false));

            const cookieBuf = Buffer.from(cookieTicket, 'utf8');
            const formBuf = Buffer.from(formTicket, 'utf8');
            const ticketMatches = cookieBuf.length > 0
                && cookieBuf.length === formBuf.length
                && crypto.timingSafeEqual(cookieBuf, formBuf);

            if (!ticketMatches) {
                return sendCampusHtml(res, '<p>登录确认凭据校验失败，请从学校中控平台重新打开班级管理系统。</p>', 403);
            }

            try {
                const result = consumeAndResolveCampusLogin({
                    db,
                    ticket: cookieTicket,
                    nowMs: Date.now(),
                    generateToken,
                    createStudentSession,
                    ensureClassForUser
                });

                if (result.role === 'teacher') {
                    clearStudentAuthCookie(req, res);
                    setAccessAuthCookie(req, res, result.accessToken);
                    return res.redirect(303, withBasePath(req, '/'));
                }

                if (result.status === 'pending_approval') {
                    clearAccessAuthCookie(req, res);
                    clearStudentAuthCookie(req, res);
                    return res.redirect(
                        303,
                        withBasePath(req, `/student?sso_status=pending&classId=${encodeURIComponent(result.classId)}`)
                    );
                }

                clearAccessAuthCookie(req, res);
                setStudentAuthCookie(req, res, result.session.token, result.session.sessionMode);
                return res.redirect(
                    303,
                    withBasePath(req, `/student?classId=${encodeURIComponent(result.classId)}`)
                );
            } catch (err) {
                if (err instanceof CampusSsoError) {
                    return sendCampusHtml(res, `<p>${escapeHtml(err.message)}</p>`, err.status || 403);
                }
                return sendCampusHtml(res, '<p>中控平台登录处理失败，请稍后重试。</p>', 500);
            }
        }
    );
};

module.exports = {
    registerCampusSsoRoutes
};
