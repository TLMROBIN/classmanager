const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { snapshot, mutate } = require('../kernel/qiwu');

test('qiwu timer splits Shanghai midnight, preserves paused time, caps long sessions and isolates accounts', t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE plugin_storage(class_id, plugin_id, storage_key, storage_value, updated_at,
        PRIMARY KEY (class_id,plugin_id,storage_key))`);
    const ctx = { db, classId: 'a', me: 'student', now: Date.parse('2026-12-25T23:55:00+08:00') };
    const get = () => snapshot(ctx, 'timer');
    const send = (action, pomodoro) => mutate(ctx, 'timer', { action, pomodoro, revision: get().revision });
    send('start', true);
    ctx.now += 600000;
    send('pause');
    ctx.now += 120000;
    assert.equal(get().elapsed, 600000);
    assert.deepEqual(get().recent.slice(0,2).map(d => d.ms), [300000,300000]);
    send('resume');
    ctx.now += 3600000;
    assert.equal(get().running, false);
    assert.equal(get().elapsed, 1500000);
    assert.equal(get().streak, 2);
    send('finish');
    assert.equal(get().recent[0].ms, 1200000);
    assert.equal(snapshot({ ...ctx, me: 'other' }, 'timer').recent[0].ms, 0);
    assert.equal(snapshot({ ...ctx, classId: 'b' }, 'timer').recent[0].ms, 0);
    send('start', false);
    ctx.now += 5 * 3600000;
    assert.equal(get().elapsed, 4 * 3600000);
});
