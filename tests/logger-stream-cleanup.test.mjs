import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Logger } from '../src/utils/logger.ts';

function waitForStreamClose(stream) {
    if (!stream || stream.closed) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for logStream close')), 2000);
        stream.once('close', () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

describe('Logger file stream lifecycle cleanup', () => {
    let tempDir;
    let loggerInstance;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-stream-cleanup-'));
        loggerInstance = new Logger();
    });

    afterEach(async () => {
        const current = loggerInstance?.logStream;
        loggerInstance?.close();
        if (current) {
            await waitForStreamClose(current);
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('re-initializing file logging closes previous WriteStream before opening a new one', async () => {
        loggerInstance.initialize({
            enabled: true,
            outputMode: 'file',
            logDir: tempDir,
            includeRequestId: false,
            includeTimestamp: false
        });
        const firstStream = loggerInstance.logStream;
        assert.ok(firstStream, 'first logStream should be created');
        loggerInstance.info('first-generation-line');

        loggerInstance.initialize({
            enabled: true,
            outputMode: 'all',
            logDir: tempDir,
            includeRequestId: false,
            includeTimestamp: false
        });
        const secondStream = loggerInstance.logStream;
        assert.ok(secondStream, 'second logStream should be created');
        assert.notEqual(secondStream, firstStream);

        await waitForStreamClose(firstStream);
        assert.equal(firstStream.writableEnded, true);
        assert.equal(firstStream.closed, true);

        loggerInstance.info('second-generation-line');
        loggerInstance.close();
        await waitForStreamClose(secondStream);

        const logFiles = fs.readdirSync(tempDir).filter((f) => f.endsWith('.log'));
        assert.equal(logFiles.length, 1);
        const content = fs.readFileSync(path.join(tempDir, logFiles[0]), 'utf8');
        assert.match(content, /first-generation-line/);
        assert.match(content, /second-generation-line/);
    });

    for (const targetMode of ['console', 'none']) {
        test(`switching outputMode from file to '${targetMode}' closes active WriteStream`, async () => {
            loggerInstance.initialize({
                enabled: true,
                outputMode: 'file',
                logDir: tempDir,
                includeRequestId: false,
                includeTimestamp: false
            });
            const openedStream = loggerInstance.logStream;
            assert.ok(openedStream);

            loggerInstance.initialize({
                outputMode: targetMode
            });

            assert.equal(loggerInstance.logStream, null);
            await waitForStreamClose(openedStream);
            assert.equal(openedStream.writableEnded, true);
            assert.equal(openedStream.closed, true);
        });
    }
});
