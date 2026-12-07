'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createDeferredHistoryBackup, queueFallbackSent, createFallbackDeliveryOutbox,
} = require('../fallback-delivery-persistence');

function fakeClock() {
  let id = 0;
  const jobs = new Map();
  return {
    jobs,
    setTimer(fn, ms) { jobs.set(++id, { fn, ms }); return id; },
    clearTimer(key) { jobs.delete(key); },
    fire() { const [key, task] = jobs.entries().next().value; jobs.delete(key); task.fn(); },
  };
}

test('non-report snapshots batch to the first five-minute deadline; regular saves cancel it', () => {
  const clock = fakeClock();
  let local = 0, remote = 0;
  const backup = createDeferredHistoryBackup({
    enabled: () => true, saveLocal: () => { local++; return true; },
    saveRemote: () => { remote++; return true; },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  for (let i = 0; i < 10; i++) backup.defer();
  assert.equal(local, 10);
  assert.equal(remote, 0);
  assert.equal(clock.jobs.size, 1);
  assert.equal(clock.jobs.values().next().value.ms, 300000);
  clock.fire();
  assert.equal(remote, 1);
  backup.defer();
  backup.cancel();
  assert.equal(clock.jobs.size, 0);
});

test('normal persistence remains immediate when compact row storage is unavailable', () => {
  const clock = fakeClock();
  let remote = 0;
  const backup = createDeferredHistoryBackup({
    enabled: () => false, saveLocal: () => assert.fail('should not defer'),
    saveRemote: () => { remote++; return true; },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  assert.equal(backup.defer(), true);
  assert.equal(remote, 1);
  assert.equal(clock.jobs.size, 0);
});

const sent = { key: '123:456', battleId: '123', channelId: '456', status: 'sent',
  sentAt: '2026-12-08T00:00:00.000Z', partsSent: 2, partsTotal: 2, messageIds: ['789','790'] };

test('only fully sent reports are queued, independently per destination', () => {
  const config = {};
  assert.equal(queueFallbackSent(config, {...sent, partsSent: 1}), false);
  assert.equal(queueFallbackSent(config, {...sent, status: 'below-threshold'}), false);
  assert.equal(queueFallbackSent(config, sent), true);
  assert.equal(queueFallbackSent(config, sent), true);
  assert.equal(queueFallbackSent(config, {...sent, key: '123:457', channelId: '457'}), true);
  assert.equal(config.battleboardState.fallbackDeliveryOutbox.length, 2);
  assert.equal(config.battleboardState.delivered, undefined);
});

test('failed writes stay in compact snapshot; restart retries the row without sending Discord again', async () => {
  let config = {};
  queueFallbackSent(config, sent);
  let writes = 0, saves = 0;
  function makeDrain() {
    return createFallbackDeliveryOutbox({
      isReady: () => true,
      getConfigs: () => [{guildId: '111', config}],
      getConfig: () => config,
      writeRow: async (id, record) => {
        assert.equal(id, '111');
        assert.equal(record.key, sent.key);
        if (++writes === 1) throw Error('temporary outage');
        // Simulate saveData normalizing the config while the request is pending.
        config = JSON.parse(JSON.stringify(config));
      },
      saveState: () => { saves++; },
    });
  }
  assert.equal(await makeDrain().flush(), 0);
  assert.equal(config.battleboardState.fallbackDeliveryOutbox.length, 1);
  // Compact snapshot omits delivered but preserves the durable outbox.
  config = JSON.parse(JSON.stringify(config));
  config.battleboardState.delivered = [];
  const drain = makeDrain();
  const first = drain.flush(), second = drain.flush();
  assert.equal(first, second);
  assert.equal(await first, 1);
  assert.equal(writes, 2);
  assert.equal(saves, 1);
  assert.equal(config.battleboardState.fallbackDeliveryOutbox.length, 0);
  assert.deepEqual(config.battleboardState.delivered, [sent]);
  assert.equal(await drain.flush(), 0);
});

test('failed remote save gets another bounded retry', () => {
  const clock = fakeClock();
  let attempts = 0;
  const backup = createDeferredHistoryBackup({
    enabled: () => true, saveLocal: () => true, saveRemote: () => ++attempts > 1,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  backup.defer();
  clock.fire();
  assert.equal(clock.jobs.size, 1);
  clock.fire();
  assert.equal(clock.jobs.size, 0);
  assert.equal(attempts, 2);
});
