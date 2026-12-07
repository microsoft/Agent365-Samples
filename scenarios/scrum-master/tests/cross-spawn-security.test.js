// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const spawn = require('cross-spawn');

test('patched spawn preserves arguments to executables without shell evaluation', () => {
    const args = ['ordinary space', '" & echo unexpected & "', '%SPAWN_TEST%', '!SPAWN_TEST!', 'a^&b|c<d>e'];
    const result = spawn.sync(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args], {
        encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
});

test('Windows batch forwarding preserves quotes, metacharacters and environment references', {
    skip: process.platform !== 'win32',
}, () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'scrum-spawn-'));
    try {
        writeFileSync(path.join(directory, 'args.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
        const command = path.join(directory, 'forward.cmd');
        writeFileSync(command, `@"${process.execPath}" "%~dp0args.js" %*\r\n`);
        const args = ['ordinary space', '" & echo unexpected & "', '%SPAWN_TEST%', '!SPAWN_TEST!', 'a^&b|c<d>e'];
        for (const name of [command, `"${command}"`]) {
            const result = spawn.sync(name, args, {
                encoding: 'utf8', timeout: 5000,
                env: { ...process.env, SPAWN_TEST: 'must-not-expand', 'SPAWN_TEST^': 'must-not-expand-either' },
            });
            assert.ifError(result.error);
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(JSON.parse(result.stdout), args);
        }
        const combined = spawn.sync(`${command} unexpected`, [], { encoding: 'utf8', timeout: 5000 });
        assert.equal(combined.error?.code, 'ENOENT', 'Command and arguments must not be interpreted as a shell expression');
        assert.throws(() => spawn.sync(command, ['first\nsecond']), TypeError);
    } finally { rmSync(directory, { recursive: true, force: true }); }
});
