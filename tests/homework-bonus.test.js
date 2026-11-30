const test = require('node:test');
const assert = require('node:assert/strict');

const { buildHomeworkUpdates, buildHomeworkConfirmMessage } = require('../public/operations/builders');

const studentMap = new Map([
    ['rep-1', { id: 'rep-1', name: '课代表甲' }],
    ['stu-1', { id: 'stu-1', name: '学生乙' }]
]);

test('homework registration uses the configured representative bonus', () => {
    const updates = buildHomeworkUpdates({
        hwSubject: '物理',
        dateVal: '2026-11-30',
        hwSelectedIds: new Set(['stu-1']),
        representatives: ['rep-1'],
        studentMap,
        homeworkPenalty: 2,
        homeworkRepresentativeBonus: 3
    });

    assert.deepEqual(updates.map(item => item.val), [-2, 3]);
    assert.match(buildHomeworkConfirmMessage({
        hwSubject: '物理',
        dateVal: '2026-11-30',
        hwSelectedIds: new Set(),
        representatives: ['rep-1'],
        studentMap,
        homeworkRepresentativeBonus: 3
    }), /课代表加分：课代表甲 \(\+3分\)/);
});

test('zero representative bonus disables the reward record', () => {
    const updates = buildHomeworkUpdates({
        hwSubject: '物理',
        dateVal: '2026-11-30',
        hwSelectedIds: new Set(),
        representatives: ['rep-1'],
        studentMap,
        homeworkRepresentativeBonus: 0
    });

    assert.equal(updates.length, 0);
});
