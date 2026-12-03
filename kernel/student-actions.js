const crypto = require('crypto');
const { STD_EVENTS } = require('./event-bus');
const { buildComputedPet, INITIAL_PET_STATUS } = require('../public/pet/state');
const {
    readPluginStorageRow,
    upsertPluginStorageValue,
    updateDomainFlag
} = require('./v2-store');
const {
    getStudentLegacyRef,
    bumpClassMetaUpdatedAt,
    buildV1CompatibleMeta
} = require('./ledger-service');

const PET_SHOP_ITEMS = Object.freeze([
    { id: 'daily_feed', name: '普通喂食', rarity: 'N', price: 8, desc: '让宠物恢复一点精力和健康。', boost: { energy: 12, health: 6 } },
    { id: 'play_ball', name: '玩具球', rarity: 'R', price: 12, desc: '让宠物开心起来。', boost: { happiness: 18, energy: 3 } },
    { id: 'premium_meal', name: '精品饲料', rarity: 'SR', price: 30, desc: '一次性全面补状态，并增加经验。', boost: { happiness: 10, health: 10, energy: 10, exp: 20 } },
    { id: 'evolution_stone', name: '进化石', rarity: 'SSR', price: 80, desc: '大幅提升经验，适合冲阶段。', boost: { happiness: 8, exp: 120 } }
]);

const PET_SPECIES_FALLBACK = Object.freeze([
    { id: 'shiba', name: '柴犬宝宝', emoji: '🐕' },
    { id: 'panda', name: '熊猫小将', emoji: '🐼' },
    { id: 'bunny', name: '兔子骑士', emoji: '🐰' },
    { id: 'cat_spirit', name: '猫咪精灵', emoji: '🐱' },
    { id: 'star_dragon', name: '星云龙宝', emoji: '🐉' },
    { id: 'moon_fox', name: '月光狐', emoji: '🦊' },
    { id: 'owl_sage', name: '智慧猫头鹰', emoji: '🦉' },
    { id: 'atom_bear', name: '原子熊', emoji: '🧸' }
]);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const parseJsonSafe = (raw, fallback = null) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
};

const readPluginValue = (db, classId, pluginId, key, fallback) => {
    const row = readPluginStorageRow(db, classId, pluginId, key);
    if (!row) return fallback;
    const parsed = parseJsonSafe(row.storage_value, fallback);
    return parsed == null ? fallback : parsed;
};

const getTreasurePrice = ({ studentStorageKey, item, redemptionHistory }) => {
    if (!item || !Array.isArray(item.ladderPrices) || item.ladderPrices.length === 0) {
        return Number(item?.price) || 0;
    }
    const studentHist = redemptionHistory?.[studentStorageKey] || {};
    const count = Number(studentHist[item.id]) || 0;
    const index = Math.min(count, item.ladderPrices.length - 1);
    return Number(item.ladderPrices[index]) || 0;
};

const buildTreasureSnapshotForStudent = (db, classId, enrollmentRow) => {
    const { storageKey } = getStudentLegacyRef(enrollmentRow);
    const treasures = readPluginValue(db, classId, 'official.treasure', 'treasures', []);
    const storage = readPluginValue(db, classId, 'official.treasure', 'storage', {});
    const redemptionHistory = readPluginValue(db, classId, 'official.treasure', 'redemptionHistory', {});
    const studentBag = isPlainObject(storage[storageKey]) ? storage[storageKey] : {};

    return {
        treasures: (Array.isArray(treasures) ? treasures : []).map((item) => ({
            ...item,
            currentPrice: getTreasurePrice({ studentStorageKey: storageKey, item, redemptionHistory }),
            ownedCount: Number(studentBag[item.id]) || 0
        })),
        bag: studentBag
    };
};

const performTreasureRedeem = ({
    db,
    eventBus,
    classId,
    enrollmentId,
    itemId,
    terminalType = 'student_tablet',
    operatorLabel = null,
    idempotencyKey = null,
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const cleanIdempotency = typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim().slice(0, 96)
        : null;
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify({
        op: 'redeem',
        enrollmentId: String(enrollmentId || ''),
        itemId: String(itemId || '')
    })).digest('hex');

    let outcome = null;
    let eventPayload = null;

    db.transaction(() => {
        const dbIdemKey = cleanIdempotency ? `${classId}:redeem:${String(enrollmentId || '')}:${cleanIdempotency}` : null;
        if (dbIdemKey) {
            const existing = db.prepare(`
                SELECT id, reason, delta_balance, meta_json
                FROM point_ledger
                WHERE class_id = ? AND idempotency_key = ?
                LIMIT 1
            `).get(classId, dbIdemKey);
            if (existing) {
                const existingMeta = parseJsonSafe(existing.meta_json, {}) || {};
                const recordedHash = existingMeta.extraFields?.idempotencyPayloadHash || null;
                if (recordedHash && recordedHash !== payloadHash) {
                    outcome = {
                        ok: false,
                        status: 409,
                        code: 'IDEMPOTENCY_KEY_CONFLICT',
                        error: '幂等键已被不同参数的兑换请求占用'
                    };
                    return;
                }
                const snap = existingMeta.extraFields?.outcomeSnapshot;
                outcome = snap
                    ? { ...snap, ok: true, replayed: true }
                    : { ok: true, replayed: true, itemName: existingMeta.extraFields?.itemName || '' };
                return;
            }
        }

        const enrollmentRow = db.prepare(`
            SELECT ce.id, ce.student_account_id, ce.status, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
            LIMIT 1
        `).get(enrollmentId, classId);

        if (!enrollmentRow) {
            outcome = { ok: false, status: 404, code: 'STUDENT_NOT_FOUND', error: '未找到学生档案' };
            return;
        }

        const { historyStudentId, storageKey } = getStudentLegacyRef(enrollmentRow);
        const treasures = readPluginValue(db, classId, 'official.treasure', 'treasures', []);
        const storage = readPluginValue(db, classId, 'official.treasure', 'storage', {});
        const logs = readPluginValue(db, classId, 'official.treasure', 'logs', []);
        const redemptionHistory = readPluginValue(db, classId, 'official.treasure', 'redemptionHistory', {});

        const treasureList = Array.isArray(treasures) ? treasures : [];
        const targetIndex = treasureList.findIndex((item) => String(item?.id) === String(itemId));
        if (targetIndex === -1) {
            outcome = { ok: false, status: 404, code: 'TREASURE_NOT_FOUND', error: '未找到对应商品' };
            return;
        }

        const item = treasureList[targetIndex];
        if ((Number(item.stock) || 0) <= 0) {
            outcome = { ok: false, status: 400, code: 'OUT_OF_STOCK', error: '库存不足' };
            return;
        }

        const currentPrice = getTreasurePrice({ studentStorageKey: storageKey, item, redemptionHistory });
        const balance = Number(enrollmentRow.balance) || 0;
        const zizai = Number(enrollmentRow.zizai) || 0;
        const penalty = Number(enrollmentRow.penalty) || 0;

        if (Number(item.price) < 0) {
            if (balance >= 0) {
                outcome = { ok: false, status: 400, code: 'REDEEM_RULE_FAILED', error: '负价格宝物只能在余额小于 0 时兑换' };
                return;
            }
            if (balance - currentPrice > 0) {
                outcome = { ok: false, status: 400, code: 'REDEEM_RULE_FAILED', error: '兑换后余额不能大于 0' };
                return;
            }
        } else if (balance < currentPrice) {
            outcome = { ok: false, status: 400, code: 'INSUFFICIENT_BALANCE', error: '可用积分余额不足' };
            return;
        }

        const nextBalance = balance - currentPrice;
        db.prepare('UPDATE class_enrollments SET balance = ? WHERE id = ?').run(nextBalance, enrollmentRow.id);

        const nextTreasures = treasureList.map((entry, idx) => (
            idx === targetIndex ? { ...entry, stock: (Number(entry.stock) || 0) - 1 } : entry
        ));
        const nextStorage = { ...(isPlainObject(storage) ? storage : {}) };
        const studentStore = { ...(isPlainObject(nextStorage[storageKey]) ? nextStorage[storageKey] : {}) };
        studentStore[item.id] = (Number(studentStore[item.id]) || 0) + 1;
        nextStorage[storageKey] = studentStore;

        const nextRedemptionHistory = { ...(isPlainObject(redemptionHistory) ? redemptionHistory : {}) };
        const studentRedemptions = { ...(isPlainObject(nextRedemptionHistory[storageKey]) ? nextRedemptionHistory[storageKey] : {}) };
        studentRedemptions[item.id] = (Number(studentRedemptions[item.id]) || 0) + 1;
        nextRedemptionHistory[storageKey] = studentRedemptions;

        const nextLogs = [{
            id: nowMs + Math.random(),
            ts: nowMs,
            studentName: enrollmentRow.name,
            action: '兑换',
            itemName: item.name,
            rarity: item.rarity || 'N',
            cost: currentPrice,
            note: terminalType === 'kiosk' ? '一体机自助兑换' : '学生端兑换'
        }, ...(Array.isArray(logs) ? logs : [])];

        upsertPluginStorageValue(db, classId, 'official.treasure', 'treasures', nextTreasures);
        upsertPluginStorageValue(db, classId, 'official.treasure', 'storage', nextStorage);
        upsertPluginStorageValue(db, classId, 'official.treasure', 'redemptionHistory', nextRedemptionHistory);
        upsertPluginStorageValue(db, classId, 'official.treasure', 'logs', nextLogs);

        const nextSeq = (Number(
            db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
        ) || 0) + 1;
        const ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
        const reason = `兑换: ${item.name}`;
        const opType = terminalType === 'kiosk' ? 'kiosk_plugin' : 'student';
        const opLabel = operatorLabel || `${enrollmentRow.name}（${terminalType === 'kiosk' ? '一体机自助' : '学生平板'}）`;
        const redeemResult = {
            itemName: item.name,
            cost: currentPrice,
            balance: nextBalance,
            ownedCount: studentStore[item.id]
        };
        const metaJson = buildV1CompatibleMeta({
            historyId: ledgerId,
            studentId: historyStudentId,
            studentName: enrollmentRow.name,
            val: -currentPrice,
            snapshot: { zizai, balance, penalty },
            type: 'spending',
            scene: '班级',
            category: '兑奖',
            extra: {
                source: terminalType === 'kiosk' ? 'kiosk-self-service' : 'student-tablet',
                extraFields: {
                    itemId: item.id,
                    itemName: item.name,
                    ...(cleanIdempotency ? { idempotencyPayloadHash: payloadHash, outcomeSnapshot: redeemResult } : {})
                }
            }
        });

        db.prepare(`
            INSERT INTO point_ledger (
                id, class_id, enrollment_id,
                delta_zizai, delta_penalty, delta_balance,
                scene, category, sub_category, reason,
                status, operator_type, operator_id, operator_label,
                source_plugin_id, idempotency_key, reverted_by_id,
                event_ts_ms, seq, meta_json
            ) VALUES (?, ?, ?, 0, 0, ?, '班级', '兑奖', NULL, ?, 'applied', ?, ?, ?, 'official.treasure', ?, NULL, ?, ?, ?)
        `).run(
            ledgerId,
            classId,
            enrollmentRow.id,
            -currentPrice,
            reason,
            opType,
            enrollmentRow.id,
            opLabel,
            dbIdemKey,
            nowMs,
            nextSeq,
            metaJson
        );

        updateDomainFlag(db, classId, 'hasHistory', true);
        updateDomainFlag(db, classId, 'hasStudents', true);
        bumpClassMetaUpdatedAt(db, classId, nowMs);

        eventPayload = {
            enrollmentId: enrollmentRow.id,
            studentName: enrollmentRow.name,
            operatorLabel: opLabel,
            deltaBalance: -currentPrice,
            reason
        };

        outcome = {
            ok: true,
            replayed: false,
            ...redeemResult
        };
    })();

    if (outcome?.ok && eventBus && eventPayload) {
        eventBus.emit({
            classId,
            eventName: STD_EVENTS.POINTS_CHANGED,
            sourcePluginId: 'official.treasure',
            testSessionId,
            timestamp: nowMs,
            payload: {
                enrollmentId: eventPayload.enrollmentId,
                studentName: eventPayload.studentName,
                operatorLabel: eventPayload.operatorLabel,
                isUndoLog: false,
                entryType: 'spending',
                suppressPopup: true,
                delta: eventPayload.deltaBalance,
                deltaZizai: 0,
                deltaPenalty: 0,
                deltaBalance: eventPayload.deltaBalance,
                scene: '班级',
                category: '兑奖',
                subCategory: null,
                reason: eventPayload.reason,
                sourcePluginId: 'official.treasure'
            }
        });
    }

    return outcome;
};

const createDefaultRawPet = (nowMs) => ({
    speciesId: '',
    nickname: '宠物蛋',
    initializedAt: nowMs,
    hatchedAt: 0,
    manualBoosts: { happiness: 0, health: 0, energy: 0, exp: 0 },
    careLog: [],
    accessories: [],
    level: 1,
    exp: 0,
    stage: 'egg',
    happiness: INITIAL_PET_STATUS.happiness,
    health: INITIAL_PET_STATUS.health,
    energy: INITIAL_PET_STATUS.energy,
    lastHistoryTs: 0,
    lastAttendanceTs: 0
});

const loadStudentPetDerivationInputs = (db, classId, enrollmentRow, historyStudentId) => {
    const ledgerRows = db.prepare(`
        SELECT delta_balance, scene, category, reason, event_ts_ms, meta_json
        FROM point_ledger
        WHERE class_id = ? AND enrollment_id = ? AND status = 'applied'
        ORDER BY event_ts_ms ASC, seq ASC
    `).all(classId, enrollmentRow.id);

    const history = ledgerRows.map((row) => {
        const meta = parseJsonSafe(row.meta_json, {}) || {};
        const val = Number(meta.val ?? row.delta_balance ?? 0);
        return {
            studentId: historyStudentId,
            ts: Number(row.event_ts_ms) || 0,
            val,
            type: meta.type || (val >= 0 ? 'bonus' : 'penalty'),
            reason: row.reason || '',
            category: row.category || '',
            isUndoLog: meta.isUndoLog === true
        };
    });

    const attendanceRecords = readPluginValue(db, classId, 'official.attendance', 'records', {});
    return {
        history,
        attendanceRecords: isPlainObject(attendanceRecords) ? attendanceRecords : {}
    };
};

const computeLivePetSnapshot = (db, classId, enrollmentRow, rawPet, nowMs) => {
    const { historyStudentId } = getStudentLegacyRef(enrollmentRow);
    const { history, attendanceRecords } = loadStudentPetDerivationInputs(db, classId, enrollmentRow, historyStudentId);
    const computed = buildComputedPet({
        pet: {
            ...createDefaultRawPet(nowMs),
            ...(isPlainObject(rawPet) ? rawPet : {})
        },
        history,
        attendanceRecords,
        student: { id: historyStudentId, name: enrollmentRow.name || '' }
    });
    return {
        ...computed,
        manualBoosts: {
            happiness: Number(computed.manualBoosts?.happiness) || 0,
            health: Number(computed.manualBoosts?.health) || 0,
            energy: Number(computed.manualBoosts?.energy) || 0,
            exp: Number(computed.manualBoosts?.exp) || 0
        },
        shopItems: PET_SHOP_ITEMS
    };
};

const readStudentPetState = (db, classId, enrollmentRow, nowMs = Date.now()) => {
    const { storageKey } = getStudentLegacyRef(enrollmentRow);
    const domain = readPluginValue(db, classId, 'official.pet', 'state', { version: 1, pets: {} });
    const petsMap = isPlainObject(domain?.pets) ? domain.pets : {};
    const rawPet = isPlainObject(petsMap[storageKey]) ? petsMap[storageKey] : createDefaultRawPet(nowMs);
    return computeLivePetSnapshot(db, classId, enrollmentRow, rawPet, nowMs);
};

const performPetAction = ({
    db,
    eventBus,
    classId,
    enrollmentId,
    action,
    itemId = null,
    nickname = '',
    terminalType = 'student_tablet',
    idempotencyKey = null,
    nowMs = Date.now(),
    testSessionId = null
}) => {
    const cleanIdempotency = typeof idempotencyKey === 'string' && idempotencyKey.trim()
        ? idempotencyKey.trim().slice(0, 96)
        : null;
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify({
        op: 'pet',
        action: String(action || ''),
        enrollmentId: String(enrollmentId || ''),
        itemId: itemId != null ? String(itemId) : null
    })).digest('hex');

    let outcome = null;
    let eventPayload = null;

    db.transaction(() => {
        const dbIdemKey = cleanIdempotency && action === 'buy'
            ? `${classId}:pet:${String(enrollmentId || '')}:${cleanIdempotency}`
            : null;
        if (dbIdemKey) {
            const existing = db.prepare(`
                SELECT id, meta_json
                FROM point_ledger
                WHERE class_id = ? AND idempotency_key = ?
                LIMIT 1
            `).get(classId, dbIdemKey);
            if (existing) {
                const existingMeta = parseJsonSafe(existing.meta_json, {}) || {};
                const recordedHash = existingMeta.extraFields?.idempotencyPayloadHash || null;
                if (recordedHash && recordedHash !== payloadHash) {
                    outcome = {
                        ok: false,
                        status: 409,
                        code: 'IDEMPOTENCY_KEY_CONFLICT',
                        error: '幂等键已被不同参数的宠物消费请求占用'
                    };
                    return;
                }
                const snap = existingMeta.extraFields?.outcomeSnapshot;
                outcome = snap
                    ? { ...snap, ok: true, replayed: true }
                    : { ok: true, replayed: true };
                return;
            }
        }

        const enrollmentRow = db.prepare(`
            SELECT ce.id, ce.student_account_id, ce.status, ce.zizai, ce.penalty, ce.balance, ce.profile_json, sa.name
            FROM class_enrollments ce
            INNER JOIN student_accounts sa ON sa.id = ce.student_account_id
            WHERE ce.id = ? AND ce.class_id = ? AND ce.status = 'active'
            LIMIT 1
        `).get(enrollmentId, classId);

        if (!enrollmentRow) {
            outcome = { ok: false, status: 404, code: 'STUDENT_NOT_FOUND', error: '未找到学生档案' };
            return;
        }

        const { historyStudentId, storageKey } = getStudentLegacyRef(enrollmentRow);
        const domain = readPluginValue(db, classId, 'official.pet', 'state', { version: 1, pets: {} });
        const petsMap = { ...(isPlainObject(domain?.pets) ? domain.pets : {}) };
        const existingPet = isPlainObject(petsMap[storageKey])
            ? { ...petsMap[storageKey] }
            : createDefaultRawPet(nowMs);

        if (action === 'hatch') {
            if (existingPet.hatchedAt > 0 && existingPet.speciesId) {
                outcome = { ok: false, status: 400, error: '该宠物已经孵化过了' };
                return;
            }
            const species = PET_SPECIES_FALLBACK[crypto.randomInt(0, PET_SPECIES_FALLBACK.length)];
            const hatchedPetRaw = {
                ...existingPet,
                speciesId: species.id,
                nickname: species.name,
                hatchedAt: nowMs,
                stage: 'young',
                level: 1,
                exp: 0,
                happiness: 80,
                health: 80,
                energy: 80
            };
            const computedHatched = computeLivePetSnapshot(db, classId, enrollmentRow, hatchedPetRaw, nowMs);
            petsMap[storageKey] = computedHatched;
            upsertPluginStorageValue(db, classId, 'official.pet', 'state', { version: 1, pets: petsMap });
            bumpClassMetaUpdatedAt(db, classId, nowMs);
            outcome = { ok: true, pet: computedHatched };
            return;
        }

        if (action === 'rename') {
            const cleanName = String(nickname || '').trim().slice(0, 12);
            if (!cleanName) {
                outcome = { ok: false, status: 400, error: '宠物昵称不能为空' };
                return;
            }
            const renamed = computeLivePetSnapshot(db, classId, enrollmentRow, { ...existingPet, nickname: cleanName }, nowMs);
            petsMap[storageKey] = renamed;
            upsertPluginStorageValue(db, classId, 'official.pet', 'state', { version: 1, pets: petsMap });
            bumpClassMetaUpdatedAt(db, classId, nowMs);
            outcome = { ok: true, pet: renamed };
            return;
        }

        if (action === 'buy') {
            if (!existingPet.hatchedAt || !existingPet.speciesId) {
                outcome = { ok: false, status: 400, error: '请先孵化宠物蛋再喂养' };
                return;
            }
            const item = PET_SHOP_ITEMS.find((entry) => entry.id === itemId);
            if (!item) {
                outcome = { ok: false, status: 404, error: '未找到对应的宠物道具' };
                return;
            }

            const balance = Number(enrollmentRow.balance) || 0;
            if (balance < item.price) {
                outcome = { ok: false, status: 400, code: 'INSUFFICIENT_BALANCE', error: '积分余额不足' };
                return;
            }

            const nextBalance = balance - item.price;
            db.prepare('UPDATE class_enrollments SET balance = ? WHERE id = ?').run(nextBalance, enrollmentRow.id);

            const prevBoosts = existingPet.manualBoosts || {};
            const nextBoosts = {
                happiness: (Number(prevBoosts.happiness) || 0) + (Number(item.boost.happiness) || 0),
                health: (Number(prevBoosts.health) || 0) + (Number(item.boost.health) || 0),
                energy: (Number(prevBoosts.energy) || 0) + (Number(item.boost.energy) || 0),
                exp: (Number(prevBoosts.exp) || 0) + (Number(item.boost.exp) || 0)
            };
            const draftPet = {
                ...existingPet,
                manualBoosts: nextBoosts,
                careLog: [{
                    id: `care_${nowMs}_${crypto.randomBytes(3).toString('hex')}`,
                    ts: nowMs,
                    itemId: item.id,
                    itemName: item.name,
                    price: item.price,
                    boost: item.boost
                }, ...(Array.isArray(existingPet.careLog) ? existingPet.careLog : [])].slice(0, 30)
            };
            const computedPet = computeLivePetSnapshot(db, classId, enrollmentRow, draftPet, nowMs);
            petsMap[storageKey] = computedPet;
            upsertPluginStorageValue(db, classId, 'official.pet', 'state', { version: 1, pets: petsMap });

            const nextSeq = (Number(
                db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM point_ledger WHERE class_id = ? AND status = 'applied'").get(classId)?.max_seq
            ) || 0) + 1;
            const ledgerId = `pl_${crypto.randomBytes(10).toString('hex')}`;
            const reason = `宠物商店: ${item.name}`;
            const opType = terminalType === 'kiosk' ? 'kiosk_plugin' : 'student';
            const opLabel = `${enrollmentRow.name}（${terminalType === 'kiosk' ? '一体机自助' : '学生平板'}）`;
            const snapResult = { pet: computedPet, balance: nextBalance };
            const metaJson = buildV1CompatibleMeta({
                historyId: ledgerId,
                studentId: historyStudentId,
                studentName: enrollmentRow.name,
                val: -item.price,
                snapshot: {
                    zizai: Number(enrollmentRow.zizai) || 0,
                    balance,
                    penalty: Number(enrollmentRow.penalty) || 0
                },
                type: 'spending',
                scene: '班级',
                category: '兑奖',
                extra: {
                    source: terminalType === 'kiosk' ? 'kiosk-self-service' : 'student-tablet',
                    extraFields: {
                        itemId: item.id,
                        itemName: item.name,
                        ...(cleanIdempotency ? { idempotencyPayloadHash: payloadHash, outcomeSnapshot: snapResult } : {})
                    }
                }
            });

            db.prepare(`
                INSERT INTO point_ledger (
                    id, class_id, enrollment_id,
                    delta_zizai, delta_penalty, delta_balance,
                    scene, category, sub_category, reason,
                    status, operator_type, operator_id, operator_label,
                    source_plugin_id, idempotency_key, reverted_by_id,
                    event_ts_ms, seq, meta_json
                ) VALUES (?, ?, ?, 0, 0, ?, '班级', '兑奖', NULL, ?, 'applied', ?, ?, ?, 'official.pet', ?, NULL, ?, ?, ?)
            `).run(
                ledgerId,
                classId,
                enrollmentRow.id,
                -item.price,
                reason,
                opType,
                enrollmentRow.id,
                opLabel,
                dbIdemKey,
                nowMs,
                nextSeq,
                metaJson
            );

            updateDomainFlag(db, classId, 'hasHistory', true);
            updateDomainFlag(db, classId, 'hasStudents', true);
            bumpClassMetaUpdatedAt(db, classId, nowMs);

            eventPayload = {
                enrollmentId: enrollmentRow.id,
                studentName: enrollmentRow.name,
                operatorLabel: opLabel,
                deltaBalance: -item.price,
                reason
            };
            outcome = { ok: true, replayed: false, ...snapResult };
            return;
        }

        outcome = { ok: false, status: 400, error: '不支持的宠物操作' };
    })();

    if (outcome?.ok && eventBus && eventPayload) {
        eventBus.emit({
            classId,
            eventName: STD_EVENTS.POINTS_CHANGED,
            sourcePluginId: 'official.pet',
            testSessionId,
            timestamp: nowMs,
            payload: {
                enrollmentId: eventPayload.enrollmentId,
                studentName: eventPayload.studentName,
                operatorLabel: eventPayload.operatorLabel,
                isUndoLog: false,
                entryType: 'spending',
                suppressPopup: true,
                delta: eventPayload.deltaBalance,
                deltaZizai: 0,
                deltaPenalty: 0,
                deltaBalance: eventPayload.deltaBalance,
                scene: '班级',
                category: '兑奖',
                subCategory: null,
                reason: eventPayload.reason,
                sourcePluginId: 'official.pet'
            }
        });
    }

    return outcome;
};

module.exports = {
    PET_SHOP_ITEMS,
    buildTreasureSnapshotForStudent,
    performTreasureRedeem,
    readStudentPetState,
    performPetAction
};
