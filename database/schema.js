const path = require('path');

const DEFAULT_DB_PATH = path.join(__dirname, 'classmanager.db');
const resolveConfiguredPath = (configuredPath, fallbackPath) => {
    if (!configuredPath) return fallbackPath;
    return path.isAbsolute(configuredPath)
        ? configuredPath
        : path.resolve(process.cwd(), configuredPath);
};

const dbPath = resolveConfiguredPath(process.env.CLASSMANAGER_DB_PATH, DEFAULT_DB_PATH);

const LEGACY_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        email TEXT,
        role TEXT DEFAULT 'user',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_login DATETIME
    );

    CREATE TABLE IF NOT EXISTS class_data (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        data_key TEXT NOT NULL,
        data_value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        UNIQUE(user_id, data_key)
    );

    CREATE INDEX IF NOT EXISTS idx_class_data_user ON class_data(user_id);
    CREATE INDEX IF NOT EXISTS idx_class_data_key ON class_data(user_id, data_key);

    CREATE TABLE IF NOT EXISTS maintenance_credentials (
        user_id INTEGER PRIMARY KEY,
        password_hash TEXT NOT NULL,
        migrated_from_legacy INTEGER DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS test_sessions (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        sim_time_ms INTEGER,
        time_speed REAL NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_test_sessions_user ON test_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_test_sessions_expires ON test_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS test_class_data (
        session_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        data_key TEXT NOT NULL,
        data_value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id, user_id, data_key),
        FOREIGN KEY (session_id) REFERENCES test_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_test_class_data_session_user ON test_class_data(session_id, user_id);

    CREATE TABLE IF NOT EXISTS test_maintenance_credentials (
        session_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        password_hash TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id, user_id),
        FOREIGN KEY (session_id) REFERENCES test_sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
`;

const V2_SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS deployment_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL DEFAULT 'personal',
        school_name TEXT,
        official_market_url TEXT,
        settings_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS school_class_catalog (
        catalog_code TEXT PRIMARY KEY,
        grade_name TEXT NOT NULL,
        class_name TEXT NOT NULL,
        display_name TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        assigned_teacher_id INTEGER,
        assigned_sso_uid TEXT,
        FOREIGN KEY (assigned_teacher_id) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS classes (
        id TEXT PRIMARY KEY,
        catalog_code TEXT UNIQUE,
        title TEXT NOT NULL,
        grade_label TEXT,
        owner_teacher_id INTEGER NOT NULL,
        terminal_mode TEXT NOT NULL DEFAULT 'hybrid',
        allow_kiosk_self_service INTEGER NOT NULL DEFAULT 0,
        tablet_session_mode TEXT NOT NULL DEFAULT 'personal',
        kiosk_playlist_json TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (owner_teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_classes_owner ON classes(owner_teacher_id);

    CREATE TABLE IF NOT EXISTS class_teachers (
        class_id TEXT NOT NULL,
        teacher_id INTEGER NOT NULL,
        role TEXT NOT NULL,
        permissions_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (class_id, teacher_id),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS school_staff_roles (
        teacher_id INTEGER NOT NULL,
        role TEXT NOT NULL,
        scope_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (teacher_id, role),
        FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS student_accounts (
        id TEXT PRIMARY KEY,
        student_no TEXT UNIQUE,
        sso_uid TEXT UNIQUE,
        name TEXT NOT NULL,
        pin_hash TEXT,
        must_change_pin INTEGER NOT NULL DEFAULT 1,
        last_sso_catalog_code TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS class_enrollments (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        student_account_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        seat_or_no TEXT,
        group_id TEXT,
        dorm_id TEXT,
        zizai REAL NOT NULL DEFAULT 0,
        penalty REAL NOT NULL DEFAULT 0,
        balance REAL NOT NULL DEFAULT 0,
        pin_hash TEXT,
        must_change_pin INTEGER NOT NULL DEFAULT 1,
        profile_json TEXT NOT NULL DEFAULT '{}',
        avatar_json TEXT NOT NULL DEFAULT '{}',
        joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        archived_at DATETIME,
        UNIQUE (class_id, student_account_id),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (student_account_id) REFERENCES student_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_class_enrollments_class_status ON class_enrollments(class_id, status);

    CREATE TABLE IF NOT EXISTS class_roles (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        name TEXT NOT NULL,
        approval_required INTEGER NOT NULL DEFAULT 0,
        capabilities_json TEXT NOT NULL,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS enrollment_roles (
        enrollment_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        PRIMARY KEY (enrollment_id, role_id),
        FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE,
        FOREIGN KEY (role_id) REFERENCES class_roles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS kiosk_devices (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        last_seen_at DATETIME,
        revoked_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS point_ledger (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        enrollment_id TEXT NOT NULL,
        delta_zizai REAL NOT NULL DEFAULT 0,
        delta_penalty REAL NOT NULL DEFAULT 0,
        delta_balance REAL NOT NULL DEFAULT 0,
        scene TEXT NOT NULL,
        category TEXT NOT NULL,
        sub_category TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        operator_type TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        operator_label TEXT NOT NULL,
        source_plugin_id TEXT NOT NULL DEFAULT 'core',
        idempotency_key TEXT UNIQUE,
        reverted_by_id TEXT,
        event_ts_ms INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_point_ledger_class_status_seq ON point_ledger(class_id, status, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_point_ledger_class_status_time ON point_ledger(class_id, status, event_ts_ms);
    CREATE INDEX IF NOT EXISTS idx_point_ledger_enrollment ON point_ledger(class_id, enrollment_id);

    CREATE TABLE IF NOT EXISTS exam_archives (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        exam_key TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        exam_date TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (class_id, exam_key),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_exam_archives_class ON exam_archives(class_id, sort_order);

    CREATE TABLE IF NOT EXISTS exam_scores (
        exam_archive_id TEXT NOT NULL,
        class_id TEXT NOT NULL,
        enrollment_id TEXT NOT NULL,
        student_key TEXT NOT NULL,
        scores_json TEXT NOT NULL DEFAULT '{}',
        legacy_rank_json TEXT,
        PRIMARY KEY (exam_archive_id, student_key),
        FOREIGN KEY (exam_archive_id) REFERENCES exam_archives(id) ON DELETE CASCADE,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_exam_scores_class_enrollment ON exam_scores(class_id, enrollment_id);

    CREATE TABLE IF NOT EXISTS plugin_packages (
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'local',
        visibility TEXT NOT NULL DEFAULT 'private',
        featured INTEGER NOT NULL DEFAULT 0,
        author_teacher_id INTEGER,
        author_name TEXT,
        maintainer_name TEXT,
        maintenance_status TEXT NOT NULL DEFAULT 'active',
        kernel_compat TEXT NOT NULL DEFAULT 'cm-plugin/v1',
        signature TEXT,
        manifest_json TEXT NOT NULL,
        server_code TEXT NOT NULL,
        ui_code TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (plugin_id, version)
    );

    CREATE TABLE IF NOT EXISTS plugin_projects (
        plugin_id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, delegate_id INTEGER,
        fork_policy TEXT NOT NULL DEFAULT 'closed',
        parent_id TEXT, parent_version TEXT, compared_version TEXT, root_id TEXT NOT NULL, home_class TEXT,
        draft_json TEXT
    );

    CREATE TABLE IF NOT EXISTS plugin_update_state (
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL, previous_version TEXT, previous_config TEXT, current_version TEXT,
        target TEXT, due INTEGER, approved_by INTEGER, fingerprint TEXT, warning TEXT,
        PRIMARY KEY(class_id, plugin_id)
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_due ON plugin_update_state(due) WHERE due IS NOT NULL;

    CREATE TABLE IF NOT EXISTS class_plugins (
        class_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        disabled_reason TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (class_id, plugin_id),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS plugin_storage (
        class_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        storage_value TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (class_id, plugin_id, storage_key),
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS kiosk_pairing_codes (
        code TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        device_name TEXT NOT NULL DEFAULT '教室一体机',
        created_by_teacher_id INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (created_by_teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_kiosk_pairing_class ON kiosk_pairing_codes(class_id, expires_at_ms);

    CREATE TABLE IF NOT EXISTS kiosk_actor_sessions (
        id TEXT PRIMARY KEY,
        kiosk_device_id TEXT NOT NULL,
        class_id TEXT NOT NULL,
        enrollment_id TEXT NOT NULL,
        actor_scope TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        idle_timeout_ms INTEGER NOT NULL,
        last_seen_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (kiosk_device_id) REFERENCES kiosk_devices(id) ON DELETE CASCADE,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_kiosk_actor_class_device ON kiosk_actor_sessions(class_id, kiosk_device_id);

    CREATE TABLE IF NOT EXISTS student_sessions (
        id TEXT PRIMARY KEY,
        student_account_id TEXT NOT NULL,
        enrollment_id TEXT NOT NULL,
        class_id TEXT NOT NULL,
        session_mode TEXT NOT NULL DEFAULT 'personal',
        auth_method TEXT NOT NULL DEFAULT 'pin',
        token_hash TEXT UNIQUE NOT NULL,
        pin_fingerprint TEXT NOT NULL DEFAULT '',
        last_seen_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (student_account_id) REFERENCES student_accounts(id) ON DELETE CASCADE,
        FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_student_sessions_account ON student_sessions(student_account_id);

    CREATE TABLE IF NOT EXISTS sso_consumed_tokens (
        replay_key TEXT PRIMARY KEY,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sso_consumed_exp ON sso_consumed_tokens(expires_at_ms);

    CREATE TABLE IF NOT EXISTS class_whispers (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        enrollment_id TEXT NOT NULL,
        student_name TEXT NOT NULL,
        content TEXT NOT NULL,
        teacher_reply TEXT,
        replied_at_ms INTEGER,
        read_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (enrollment_id) REFERENCES class_enrollments(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_class_whispers_class_created ON class_whispers(class_id, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS class_claim_requests (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        teacher_id INTEGER NOT NULL,
        catalog_code TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        note TEXT,
        review_note TEXT,
        reviewed_by INTEGER,
        created_at_ms INTEGER NOT NULL,
        reviewed_at_ms INTEGER,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_class_claim_requests_status ON class_claim_requests(status, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_class_claim_requests_class ON class_claim_requests(class_id, status);

    CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        owner_teacher_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        token_type TEXT NOT NULL DEFAULT 'operator',
        token_prefix TEXT NOT NULL DEFAULT '',
        token_hash TEXT UNIQUE NOT NULL,
        scopes_json TEXT NOT NULL DEFAULT '[]',
        max_delta REAL NOT NULL DEFAULT 50,
        expires_at_ms INTEGER,
        last_used_at_ms INTEGER,
        revoked_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE,
        FOREIGN KEY (owner_teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_agent_tokens_class ON agent_tokens(class_id, revoked_at_ms);
    CREATE INDEX IF NOT EXISTS idx_agent_tokens_hash ON agent_tokens(token_hash);

    CREATE TABLE IF NOT EXISTS plugin_sandbox_drafts (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        package_id TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1.0.0',
        payload_json TEXT NOT NULL,
        validation_json TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL DEFAULT 'manual_paste',
        created_by_label TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft',
        created_at_ms INTEGER NOT NULL,
        promoted_at_ms INTEGER,
        FOREIGN KEY (class_id) REFERENCES classes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_plugin_sandbox_drafts_class ON plugin_sandbox_drafts(class_id, status, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS plugin_market_submissions (
        id TEXT PRIMARY KEY,
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        target_channel TEXT NOT NULL DEFAULT 'official_market',
        submitter_teacher_id INTEGER NOT NULL,
        submitter_name TEXT NOT NULL,
        class_id TEXT,
        package_json TEXT NOT NULL,
        validation_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        review_note TEXT,
        reviewed_by INTEGER,
        created_at_ms INTEGER NOT NULL,
        reviewed_at_ms INTEGER,
        FOREIGN KEY (submitter_teacher_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_plugin_market_submissions_status ON plugin_market_submissions(status, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS campus_accounts (
        id TEXT PRIMARY KEY,
        school_id TEXT NOT NULL,
        external_id TEXT,
        number TEXT NOT NULL,
        role TEXT NOT NULL,
        local_user_id INTEGER,
        student_account_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (school_id, external_id),
        UNIQUE (school_id, role, number),
        FOREIGN KEY (local_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (student_account_id) REFERENCES student_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_campus_accounts_user ON campus_accounts(school_id, local_user_id);
    CREATE INDEX IF NOT EXISTS idx_campus_accounts_student ON campus_accounts(school_id, student_account_id);

    CREATE TABLE IF NOT EXISTS campus_login_attempts (
        ticket_hash TEXT PRIMARY KEY,
        identity_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_campus_login_attempts_exp ON campus_login_attempts(expires_at_ms);
`;

const SCHEMA_SQL = `${LEGACY_SCHEMA_SQL}\n${V2_SCHEMA_SQL}`;

const V2_TABLES = Object.freeze([
    'deployment_settings',
    'school_class_catalog',
    'classes',
    'class_teachers',
    'school_staff_roles',
    'student_accounts',
    'class_enrollments',
    'class_roles',
    'enrollment_roles',
    'kiosk_devices',
    'point_ledger',
    'exam_archives',
    'exam_scores',
    'plugin_packages',
    'class_plugins',
    'plugin_projects',
    'plugin_update_state',
    'plugin_storage',
    'kiosk_pairing_codes',
    'kiosk_actor_sessions',
    'student_sessions',
    'sso_consumed_tokens',
    'class_whispers',
    'class_claim_requests',
    'agent_tokens',
    'plugin_sandbox_drafts',
    'plugin_market_submissions',
    'campus_accounts',
    'campus_login_attempts'
]);

const ensureStage1Columns = (db) => {
    const classCols = new Set(db.prepare('PRAGMA table_info(classes)').all().map((col) => col.name));
    if (!classCols.has('terminal_mode')) {
        db.exec("ALTER TABLE classes ADD COLUMN terminal_mode TEXT NOT NULL DEFAULT 'hybrid'");
    }
    if (!classCols.has('allow_kiosk_self_service')) {
        db.exec('ALTER TABLE classes ADD COLUMN allow_kiosk_self_service INTEGER NOT NULL DEFAULT 0');
    }

    const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((col) => col.name));
    if (!userCols.has('sso_uid')) {
        db.exec('ALTER TABLE users ADD COLUMN sso_uid TEXT');
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sso_uid ON users(sso_uid) WHERE sso_uid IS NOT NULL');

    const studentSessionCols = new Set(db.prepare('PRAGMA table_info(student_sessions)').all().map((col) => col.name));
    if (!studentSessionCols.has('auth_method')) {
        db.exec("ALTER TABLE student_sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'pin'");
    }

    const catalogCols = new Set(db.prepare('PRAGMA table_info(school_class_catalog)').all().map((col) => col.name));
    if (!catalogCols.has('assigned_teacher_id')) {
        db.exec('ALTER TABLE school_class_catalog ADD COLUMN assigned_teacher_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    }
    if (!catalogCols.has('assigned_sso_uid')) {
        db.exec('ALTER TABLE school_class_catalog ADD COLUMN assigned_sso_uid TEXT');
    }

    const enrollCols = new Set(db.prepare('PRAGMA table_info(class_enrollments)').all().map((col) => col.name));
    if (!enrollCols.has('pin_hash')) {
        db.exec('ALTER TABLE class_enrollments ADD COLUMN pin_hash TEXT');
    }
    if (!enrollCols.has('must_change_pin')) {
        db.exec('ALTER TABLE class_enrollments ADD COLUMN must_change_pin INTEGER NOT NULL DEFAULT 1');
    }
    if (!enrollCols.has('pin_hash') || !enrollCols.has('must_change_pin')) {
        db.exec(`
            UPDATE class_enrollments
            SET pin_hash = (
                SELECT sa.pin_hash FROM student_accounts sa WHERE sa.id = class_enrollments.student_account_id
            ),
                must_change_pin = COALESCE((
                SELECT sa.must_change_pin FROM student_accounts sa WHERE sa.id = class_enrollments.student_account_id
            ), 1)
            WHERE pin_hash IS NULL
              AND (
                  SELECT COUNT(*)
                  FROM class_enrollments ce2
                  WHERE ce2.student_account_id = class_enrollments.student_account_id
              ) = 1
        `);
    }

    const unlinkedNoRows = db.prepare(`
        SELECT ce.id, ce.profile_json
        FROM class_enrollments ce
        INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
        WHERE sa.student_no IS NULL OR trim(sa.student_no) = ''
    `).all();
    const updateQuarantinedProfileStmt = db.prepare('UPDATE class_enrollments SET profile_json = ? WHERE id = ?');
    for (const row of unlinkedNoRows) {
        try {
            const profile = JSON.parse(row.profile_json || '{}');
            if (!profile || typeof profile !== 'object') continue;
            const rawNo = profile.rawStudentNo != null ? String(profile.rawStudentNo).trim() : '';
            if (!rawNo) continue;
            if (!profile.legacyConflictStudentNo) {
                profile.legacyConflictStudentNo = rawNo;
            }
            profile.rawStudentNo = '';
            updateQuarantinedProfileStmt.run(JSON.stringify(profile), row.id);
        } catch (_) {
            // Ignore malformed JSON profile rows
        }
    }

    const candidateScoreRows = db.prepare(`
        SELECT exam_archive_id, class_id, enrollment_id, student_key
        FROM exam_scores
        WHERE enrollment_id NOT LIKE 'review:%' AND enrollment_id NOT LIKE 'legacy:%'
    `).all();
    if (candidateScoreRows.length > 0) {
        const allClassEnrollments = db.prepare(`
            SELECT id, class_id, student_account_id, profile_json
            FROM class_enrollments
        `).all();
        const enrollByClass = new Map();
        const keyCountsByClass = new Map();
        for (const enr of allClassEnrollments) {
            if (!enrollByClass.has(enr.class_id)) enrollByClass.set(enr.class_id, new Map());
            if (!keyCountsByClass.has(enr.class_id)) keyCountsByClass.set(enr.class_id, new Map());
            let legacyKey = enr.student_account_id;
            try {
                const parsedProfile = JSON.parse(enr.profile_json || '{}');
                if (parsedProfile && parsedProfile.legacyId != null) {
                    legacyKey = String(parsedProfile.legacyId);
                }
            } catch (_) {
                // Keep default student_account_id fallback
            }
            enrollByClass.get(enr.class_id).set(enr.id, { legacyKey });
            const countsMap = keyCountsByClass.get(enr.class_id);
            countsMap.set(legacyKey, (countsMap.get(legacyKey) || 0) + 1);
        }

        const markReviewScoreStmt = db.prepare(`
            UPDATE exam_scores
            SET enrollment_id = ?
            WHERE exam_archive_id = ? AND student_key = ?
        `);
        for (const sRow of candidateScoreRows) {
            const classEnrollMap = enrollByClass.get(sRow.class_id);
            const countsMap = keyCountsByClass.get(sRow.class_id);
            const matchedEnr = classEnrollMap ? classEnrollMap.get(sRow.enrollment_id) : null;
            const cleanKey = String(sRow.student_key);
            const keyCount = countsMap ? (countsMap.get(cleanKey) || 0) : 0;
            if (!matchedEnr || keyCount > 1 || (matchedEnr.legacyKey !== cleanKey && keyCount > 0)) {
                markReviewScoreStmt.run(`review:${cleanKey}`, sRow.exam_archive_id, sRow.student_key);
            }
        }
    }
};

const ensureSchema = (db) => {
    db.exec(SCHEMA_SQL);
    ensureStage1Columns(db);
};

const countAdmins = (db) => {
    const row = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get();
    return Number(row?.count) || 0;
};

module.exports = {
    SCHEMA_SQL,
    LEGACY_SCHEMA_SQL,
    V2_SCHEMA_SQL,
    V2_TABLES,
    dbPath,
    ensureSchema,
    countAdmins
};
