const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BorosDatabase } = require('../src/db');
const { resolvePricing, calculateCost } = require('../src/pricing_registry');

test('resolvePricing and calculateCost include cache_read discount', () => {
    const p = resolvePricing('claude-3-5-sonnet');
    assert.equal(p.provider, 'Anthropic');
    assert.equal(p.input, 3.0);
    assert.equal(p.output, 15.0);
    assert.equal(p.cache_read, 0.3);

    const calc = calculateCost('claude-3-5-sonnet', 1_000_000, 1_000_000, 1_000_000);
    assert.equal(calc.inputCost, 3.0);
    assert.equal(calc.outputCost, 15.0);
    assert.equal(calc.cacheCost, 0.3);
    assert.equal(calc.totalCost, 18.3);
});

test('BorosDatabase inserts, filters, clamps params, and migrates in transaction', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boros-db-test-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = new BorosDatabase(dbPath);

    try {
        db.insertEvent({
            timestamp: new Date().toISOString(),
            agent: 'codex-desktop',
            source: 'codex-desktop',
            session_id: 'sess-1',
            model: 'gpt-4o',
            state: 'idle',
            current_input: 1000,
            current_output: 500,
            current_cache_read: 2000,
            total_input: 3000,
            total_output: 500,
            context_window: 128000,
            cwd: '/tmp/app'
        });

        assert.equal(db.getTotalEventCount(), 1);
        const rows = db.getFilteredEvents({ agent: 'codex-desktop', limit: 'invalid', offset: -5 });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].model, 'gpt-4o');

        // Invalid days param should be safely clamped instead of producing NaN
        const daily = db.getDailyStats('not-a-number');
        assert.equal(daily.length, 1);
        assert.equal(daily[0].requests, 1);

        // Save and load poll state
        db.savePollState('test_key', { offset: 42 });
        assert.deepEqual(db.loadPollState('test_key'), { offset: 42 });
    } finally {
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
