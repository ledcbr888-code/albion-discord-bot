'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAutoBattleOnlineWindow, formatBeforeOnline } = require('../auto-battle-online-window');
const { createBattleboardIntegration } = require('../battleboard-integration');
const readyAt = Date.parse('2026-11-30T13:00:00Z');
const time = ms => new Date(ms).toISOString();
const battle = (end, start = end - 60000) => ({ startTime: time(start), endTime: time(end) });
function fixture() {
    let now = readyAt;
    const w = createAutoBattleOnlineWindow({ now: () => now });
    return { w, advance: ms => { now += ms; }, set: ms => { now = ms; } };
}
test('startup rejects downtime battles even if first discovered after READY; spanning battles are eligible', () => {
    const { w, advance } = fixture();
    assert.equal(w.classify(battle(readyAt - 1)).status, 'offline');
    assert.equal(w.ready(), readyAt);
    advance(600000);
    assert.equal(w.classify(battle(readyAt - 6*3600000)).status, 'before-online');
    assert.equal(w.classify(battle(readyAt - 1)).status, 'before-online');
    assert.equal(w.classify(battle(readyAt)).status, 'eligible');
    assert.equal(w.classify(battle(readyAt+300000, readyAt-300000)).status, 'eligible');
    assert.match(formatBeforeOnline('123', w.classify(battle(readyAt-1))), /ข้าม Battle เนื่องจากจบก่อนบอทออนไลน์/);
});
test('disconnect pauses sends and recovery starts a fresh window once, not on duplicate ready/resume', () => {
    const { w, advance } = fixture();
    w.ready(); advance(60000);
    w.disconnect(0); w.disconnect(0);
    assert.equal(w.isOnline(), false);
    assert.throws(() => w.assertEligible(battle(readyAt+1)), /offline/);
    advance(3600000);
    assert.equal(w.reconnect(0), readyAt+3660000);
    assert.equal(w.classify(battle(readyAt+60000)).status, 'before-online');
    assert.equal(w.classify(battle(readyAt+3660000)).status, 'eligible');
    advance(10000);
    assert.equal(w.reconnect(0), null);
    assert.equal(w.ready(), null);
    assert.equal(w.classify(battle(readyAt+3660000)).status, 'eligible');
    assert.throws(() => w.assertEligible(battle(readyAt+60000)), /before-online/);
});
test('multiple disconnected shards remain paused until all recover; initial shard events cannot open early', () => {
    const { w, advance } = fixture();
    w.disconnect(0); assert.equal(w.reconnect(0), null);
    assert.equal(w.isOnline(), false);
    w.ready(); w.disconnect(0); w.disconnect(1); advance(5000);
    assert.equal(w.reconnect(0), null);
    assert.equal(w.isOnline(), false);
    assert.equal(w.reconnect(1), readyAt+5000);
});
test('no fake end timestamp: invalid/missing/reversed/future end deferred; official aliases and epoch supported', () => {
    const { w, advance } = fixture(); w.ready(); advance(10000);
    for (const input of [{}, {startTime: time(readyAt-1000)}, {endTime:'bad'}, {endTime:'0'}, {endTime: true}, battle(readyAt+20000), battle(readyAt+1000,readyAt+2000)]) {
        assert.equal(w.classify(input).status, 'unknown-end');
    }
    assert.equal(w.classify({StartTime:time(readyAt-1000),EndTime:time(readyAt+1000)}).status,'eligible');
    assert.equal(w.classify({end_time:(readyAt+1000)/1000}).status,'eligible');
    assert.equal(w.classify({endTime:readyAt-1}).status,'before-online');
});
test('fresh process cannot restore previous online window from historical state', () => {
    const { w, advance } = fixture(); w.ready(); advance(3600000);
    const fresh = createAutoBattleOnlineWindow({now:()=>readyAt+3600000}); fresh.ready();
    assert.equal(fresh.classify(battle(readyAt+1000)).status,'before-online');
    assert.equal(w.classify(battle(readyAt+1000)).status,'eligible');
});
test('production fallback guard runs before report rendering and rechecks every actual Discord send', () => {
    const source = fs.readFileSync(path.join(__dirname,'..','index.js'),'utf8');
    const scanner = source.slice(source.indexOf('async function checkAutoBattlesForGuild()'), source.indexOf('async function checkAutoBattlesForGuild()')+70000);
    assert.match(scanner,/if \(!autoBattleOnlineWindow\.isOnline\(\)\) return/);
    const gate = scanner.indexOf('const onlineDecision = autoBattleOnlineWindow.classify(officialBattle)');
    const render = scanner.indexOf('const result = await buildBattleReportPayload');
    assert.ok(gate>=0 && render>gate);
    const skip = scanner.slice(gate, render);
    assert.match(skip,/processedBattles\.add\(String\(latestMatchId\)\)/);
    assert.match(skip,/detailRetryStates\.delete/);
    assert.match(skip,/unknown-end[\s\S]+scheduleAutoBattleDetailRetry/);
    assert.match(scanner,/autoBattleOnlineWindow\.assertEligible\(officialBattle\);\s*(?:const sentMessage = )?await channel\.send\(payload\)/);
    assert.match(source,/client\.once\('clientReady', async \(\) => \{\s*const onlineSince = autoBattleOnlineWindow\.ready\(\)/);
    assert.match(source,/client\.on\('shardDisconnect'[\s\S]{0,120}autoBattleOnlineWindow\.disconnect/);
    assert.match(source,/client\.on\('shardReconnecting'[\s\S]{0,120}autoBattleOnlineWindow\.disconnect/);
    assert.match(source,/client\.on\('shardResume'[\s\S]{0,120}reopenAutoBattleWindow/);
    assert.match(source,/client\.on\('shardReady', shardId => reopenAutoBattleWindow\(shardId\)\)/);
    assert.match(source,/onDeliveryRecord: persistReportedBattleRow,\s*autoBattleOnlineWindow,/);
});
test('Battleboard: pending pre-online battle is skipped, new battle sent, unknown end remains pending', async () => {
    const oldFetch=global.fetch;
    const keys=['BATTLEBOARD_API_URL','BOT_API_KEY','BATTLEBOARD_DELIVERY_ACK_ENABLED'];
    const env=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
    const now=Date.now(), cutoff=now-600000;
    // The fake clock must advance past new battle end, without opening a new window.
    let clock=cutoff;
    const window=createAutoBattleOnlineWindow({now:()=>clock});window.ready();clock=now;
    const serverId='1165745441120452638',channelId='1165745442026422396';
    const oldId='1001',freshId='1002',unknownId='1003';
    const event=id=>({battle_id:id,checked_at:time(now-1000),matches:[{type:'guild',id:'guild-one',name:'Guild One'}]});
    const config={guilds:[{id:'guild-one',name:'Guild One'}],players:[],autoBattles:[{targetGuild:'Guild One',targetGuildId:'guild-one',channelId,minFrames:0,enabled:true}],battleboardState:{
        cursorInitialized:true,eventCursor:{after:time(now-3600000),afterBattleId:'1000'},
        pendingEvents:[{battleId:oldId,event:event(oldId),queuedAt:time(now-1200000),attempts:1}],
        delivered:[{key:oldId+':'+channelId,battleId:oldId,channelId,status:'sending',partsSent:1,messageIds:['old-message'],eventCheckedAt:time(now-1200000)}],
        deliveryAckOutbox:[]
    }};
    process.env.BATTLEBOARD_API_URL='https://battleboard.example';process.env.BOT_API_KEY='x'.repeat(40);process.env.BATTLEBOARD_DELIVERY_ACK_ENABLED='false';
    let fetchEvents=0;const sent=[],built=[],processed=[],durable=[];
    global.fetch=async (urlValue)=>{
        const url=new URL(String(urlValue));let body={};
        if(url.pathname==='/api/bot-tracked-entities'&&url.searchParams.get('mode')==='events') body={items:fetchEvents++===0?[event(freshId),event(unknownId)]:[]};
        else if(url.pathname==='/api/bot-battle-detail'){
            const id=url.searchParams.get('id');
            const times=id===unknownId?{startTime:time(cutoff-10000)}:battle(id===oldId?cutoff-10000:cutoff+10000);
            body={ready:true,detailSchemaVersion:5,detail:{...times,guilds:{'guild-one':{id:'guild-one',name:'Guild One'}}}};
        }else if(url.pathname==='/api/bot-tracked-entities') body={counts:{guilds:1,players:0}};
        else throw Error('Unexpected URL '+url.href);
        return{ok:true,status:200,text:async()=>JSON.stringify(body)};
    };
    const integration=createBattleboardIntegration({autoBattleOnlineWindow:window,client:{channels:{fetch:async()=>({send:async payload=>{sent.push(payload);return{id:'new-message'}}})}},getAllGuildConfigs:()=>[{guildId:serverId,config}],getGuildConfig:()=>config,saveData:()=>{},onDeliveryRecord:async(_id,r)=>durable.push(r),markBattleProcessed:(_id,id)=>processed.push(id),isBattleProcessed:(_id,id)=>processed.includes(id),buildBattleReportPayload:async(id)=>{built.push(id);return{totalFame:500000,totalKills:1,totalDeaths:0,payload:{files:[Buffer.from('image')],content:'report'}}}});
    try {
        await integration.tick();
        assert.deepEqual(built,[freshId]);
        assert.equal(sent.length,2);
        assert.match(sent[0].content,/Battle ID: 1002/);
        assert.deepEqual(processed,[oldId,freshId]);
        assert.equal(config.battleboardState.delivered.find(r=>r.battleId===oldId).status,'skipped-offline');
        assert.deepEqual(config.battleboardState.delivered.find(r=>r.battleId===oldId).messageIds,['old-message']);
        assert.ok(durable.some(r=>r.battleId===oldId&&r.status==='skipped-offline'));
        assert.deepEqual(config.battleboardState.pendingEvents.map(e=>e.battleId),[unknownId]);
        window.disconnect(0);
        integration.stop();await integration.tick();
        assert.equal(sent.length,2);
    }finally{integration.stop();global.fetch=oldFetch;for(const [k,v] of Object.entries(env)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
});
