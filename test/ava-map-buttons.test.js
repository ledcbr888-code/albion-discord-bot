const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } = require('discord.js');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const maps = require('../ava-maps.js').MAPS;
const suggestions = maps.slice(0, 3).map((name, i) => ({ name, score: 1 - i / 10 }));
const gid = '123456789012345678', token = 'testtoken';

const build = vm.runInNewContext(
    src.slice(src.indexOf('function avaSelectionComponents('), src.indexOf('async function resolveAvaMapName(')) + '\navaSelectionComponents',
    { ActionRowBuilder, ButtonBuilder, ButtonStyle }
);

test('AVA shows the two best ranked map names as primary buttons and preserves retry/cancel', () => {
    const [mapRow, actionRow] = build(gid, token, suggestions).map(row => row.toJSON());
    assert.equal(mapRow.components.length, 2);
    for (let i = 0; i < 2; i++) {
        const button = mapRow.components[i];
        assert.equal(button.type, 2);
        assert.equal(button.style, ButtonStyle.Primary);
        assert.equal(button.label, suggestions[i].name);
        assert.equal(button.custom_id, 'ava_select:' + gid + ':' + token + ':' + suggestions[i].name);
        assert.ok(button.custom_id.length <= 100);
    }
    assert.equal(actionRow.components[0].custom_id, 'ava_retry:' + gid + ':' + token);
    assert.equal(actionRow.components[1].custom_id, 'ava_cancel:' + gid + ':' + token);
    assert.equal(build(gid, token, suggestions.slice(0, 1))[0].toJSON().components.length, 1);
});

test('AVA initial scan and retry both request two candidates without changing ranking', () => {
    assert.equal((src.match(/getAvaMapSuggestions\(ocrCandidates, 2\)/g) || []).length, 2);
    assert.match(src, /suggestions\.push\(\.\.\.localAliasSuggestions\.slice\(0, 2\)\)/);
});

function selectionFixture() {
    const start = src.indexOf("        const parts = String(interaction.customId || '').split(':');");
    const end = src.indexOf('\n    }\n\n    if (interaction.isButton()) {', start);
    assert.ok(start >= 0 && end > start);
    const pending = { guildId: gid, userId: 'owner', suggestions: suggestions.slice(0, 2), ocrCandidates: [], ocrName: 'OCR' };
    const avaPendingSelections = new Map([[token, pending]]);
    const delivered = [], replies = [], fetched = [];
    let resume;
    const pause = new Promise(resolve => { resume = resolve; });
    const handler = vm.runInNewContext('(async function(interaction) {\n' + src.slice(start, end) + '\n})', {
        avaPendingSelections,
        console: { log() {}, warn() {}, error() {} },
        withAvaTimeout: async promise => promise,
        downloadAvaImageBuffer: async (_, name) => { fetched.push(name); return Buffer.from('map'); },
        avaIdentityFallback: name => ({ name, tier: 'T6' }),
        avaDataPointCount: () => 0,
        AttachmentBuilder,
        require: name => { assert.equal(name, './ava-maps.js'); return require('../ava-maps.js'); }
    });
    function interaction(name, userId = 'owner') {
        return {
            customId: 'ava_select:' + gid + ':' + token + ':' + name,
            user: { id: userId },
            channelId: 'channel',
            isButton: () => true,
            replied: false,
            deferred: false,
            reply: async payload => { replies.push(payload); },
            update: async payload => { assert.equal(payload.components.length, 0); await pause; },
            editReply: async () => {},
            channel: { send: async payload => delivered.push(payload) }
        };
    }
    return { handler, interaction, pending, delivered, fetched, replies, resume, avaPendingSelections };
}

test('AVA map button validates owner and offered map, then uses existing delivery exactly once', async () => {
    const f = selectionFixture();
    await f.handler(f.interaction(suggestions[0].name, 'other'));
    await f.handler(f.interaction(suggestions[2].name));
    assert.equal(f.replies.length, 2);
    assert.equal(f.fetched.length, 0);
    const first = f.handler(f.interaction(suggestions[1].name));
    assert.equal(f.pending.selecting, true);
    await f.handler(f.interaction(suggestions[0].name));
    assert.equal(f.replies.length, 3);
    f.resume();
    await first;
    assert.deepEqual(f.fetched, [suggestions[1].name]);
    assert.equal(f.delivered.length, 1);
    assert.equal(f.avaPendingSelections.has(token), false);
});
