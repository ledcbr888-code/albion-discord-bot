'use strict';

// Auto-Battle only: a fresh reporting window starts after Discord becomes
// ready. Keep the boundary in memory, not in tracking.json: downtime must not
// be replayed after a new process starts.
function timestamp(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    const s = String(value).trim();
    if (!s) return null;
    const n = /^\d{10}$/.test(s) ? Number(s) * 1000
        : /^\d{13}$/.test(s) ? Number(s)
        : /^\d+$/.test(s) ? NaN : Date.parse(s);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function createAutoBattleOnlineWindow({ now = Date.now } = {}) {
    let initialized = false;
    let cutoff = null;
    const disconnectedShards = new Set();
    const open = () => { cutoff = now(); return cutoff; };
    function ready() {
        if (initialized) return null;
        initialized = true;
        disconnectedShards.clear();
        return open();
    }
    function disconnect(shardId) {
        disconnectedShards.add(shardId);
        cutoff = null;
    }
    function reconnect(shardId) {
        if (!initialized || !disconnectedShards.delete(shardId)) return null;
        if (disconnectedShards.size) return null;
        return open();
    }
    function classify(battle) {
        if (cutoff === null) return { status: 'offline', cutoff };
        const end = timestamp(battle?.endTime ?? battle?.EndTime ?? battle?.end_time);
        const start = timestamp(battle?.startTime ?? battle?.StartTime ?? battle?.start_time);
        if (end === null || end > now() || (start !== null && end < start)) {
            return { status: 'unknown-end', cutoff };
        }
        return { status: end < cutoff ? 'before-online' : 'eligible', cutoff, end };
    }
    function assertEligible(battle) {
        const decision = classify(battle);
        if (decision.status === 'eligible') return;
        const error = new Error('Auto-Battle online window: ' + decision.status);
        error.code = 'AUTO_BATTLE_ONLINE_WINDOW';
        throw error;
    }
    return { ready, disconnect, reconnect, classify, assertEligible, isOnline: () => cutoff !== null };
}

function formatBeforeOnline(battleId, decision) {
    return '⏭️ [Auto-Battle] ข้าม Battle เนื่องจากจบก่อนบอทออนไลน์' +
        ' | Battle ID=' + String(battleId) +
        ' | BattleEnd=' + new Date(decision.end).toISOString() +
        ' | OnlineSince=' + new Date(decision.cutoff).toISOString();
}

module.exports = { createAutoBattleOnlineWindow, formatBeforeOnline };
