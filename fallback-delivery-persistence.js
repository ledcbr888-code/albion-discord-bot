'use strict';

// Batch only non-report scanner bookkeeping. A real report or configuration
// change still uses the existing normal backup scheduler.
function createDeferredHistoryBackup({
  enabled, saveLocal, saveRemote, intervalMs = 5 * 60 * 1000,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let timer = null;
  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }
  function schedule() {
    if (timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      if (saveRemote() !== true) schedule();
    }, intervalMs);
    timer?.unref?.();
  }
  function defer() {
    if (!enabled()) return saveRemote();
    const saved = saveLocal();
    // Preserve the first deadline, even when a scanner is busy.
    schedule();
    return saved;
  }
  return { defer, cancel };
}

function deliveryState(config) {
  if (!config.battleboardState || typeof config.battleboardState !== 'object') {
    config.battleboardState = {};
  }
  return config.battleboardState;
}
function pendingRecords(config) {
  return Array.isArray(config?.battleboardState?.fallbackDeliveryOutbox)
    ? config.battleboardState.fallbackDeliveryOutbox : [];
}

// Store only fully acknowledged Discord reports. The outbox stays in the
// compact snapshot until the separate delivery row has been acknowledged.
function queueFallbackSent(config, record) {
  if (!config || record?.status !== 'sent' || !record.key ||
      !/^\d+$/.test(String(record.battleId)) ||
      !/^\d+$/.test(String(record.channelId)) ||
      record.key !== String(record.battleId) + ':' + String(record.channelId) ||
      !(Number(record.partsTotal) > 0) || record.partsSent !== record.partsTotal) {
    return false;
  }
  const state = deliveryState(config);
  const pending = pendingRecords(config);
  const copy = JSON.parse(JSON.stringify(record));
  state.fallbackDeliveryOutbox = [...pending.filter(x => x?.key !== copy.key), copy];
  return true;
}

function createFallbackDeliveryOutbox({
  isReady, getConfigs, getConfig, writeRow, saveState,
  onError = () => {}, onSuccess = () => {}, maxBatch = 20,
}) {
  let active = null;
  async function drain() {
    if (!isReady()) return 0;
    const work = [];
    for (const { guildId, config } of getConfigs()) {
      for (const record of pendingRecords(config)) {
        if (work.length >= maxBatch) break;
        work.push({ guildId, record });
      }
      if (work.length >= maxBatch) break;
    }
    let saved = 0;
    for (const { guildId, record } of work) {
      try {
        await writeRow(guildId, record);
        // saveData normalizes/replaces config objects. Reacquire after await.
        const config = getConfig(guildId);
        if (!config) continue;
        const pending = pendingRecords(config);
        const current = pending.find(x => x?.key === record.key);
        if (!current || current.sentAt !== record.sentAt) continue;
        const state = deliveryState(config);
        const delivered = Array.isArray(state.delivered) ? state.delivered : [];
        const existing = delivered.find(x => x?.key === record.key);
        // Keep richer already-confirmed evidence from the other delivery path.
        if (!existing || existing.status !== 'sent') {
          state.delivered = [...delivered.filter(x => x?.key !== record.key), record].slice(-2000);
        }
        state.fallbackDeliveryOutbox = pending.filter(x => x?.key !== record.key);
        saved++;
        onSuccess(guildId, record);
      } catch (error) {
        // Retain the outbox for retry; do not retry the Discord send.
        onError(guildId, record, error);
      }
    }
    if (saved) saveState();
    return saved;
  }
  function flush() {
    if (active) return active;
    active = Promise.resolve().then(drain).finally(() => { active = null; });
    return active;
  }
  return { flush };
}
module.exports = { createDeferredHistoryBackup, queueFallbackSent, createFallbackDeliveryOutbox };
