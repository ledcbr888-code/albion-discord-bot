'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const headerFunction = source.match(/function supabaseHeaders\(\) \{[\s\S]*?\n\}/)?.[0];
assert.ok(headerFunction, 'Production header builder must be present');

function headersFor(key) {
    return JSON.parse(JSON.stringify(vm.runInNewContext(
        headerFunction + '\nsupabaseHeaders();',
        { SUPABASE_SERVICE_ROLE_KEY: key }
    )));
}

test('legacy service-role key retains existing authorization headers', () => {
    const key = 'fake-legacy-test-key';
    assert.deepEqual(headersFor(key), {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Prefer: 'return=representation'
    });
});

test('modern secret key is sent only in apikey, never as Bearer JWT', () => {
    const key = 'sb_secret_fake-test-only';
    const headers = headersFor(key);
    assert.deepEqual(headers, {
        apikey: key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Prefer: 'return=representation'
    });
    assert.equal(Object.hasOwn(headers, 'Authorization'), false);
});
