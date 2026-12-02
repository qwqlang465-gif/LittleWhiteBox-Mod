import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNovelAIAccountProbe } from '../novel-request-config.js';

test('official account check uses the subscription endpoint for all official image endpoints', () => {
    for (const imageApi of ['', 'https://image.novelai.net/', 'https://image.novelai.net/ai/generate-image-stream']) {
        assert.equal(resolveNovelAIAccountProbe(imageApi), 'https://image.novelai.net/user/subscription');
    }
});

test('a custom endpoint credential stays scoped to its configured service', () => {
    for (const imageApi of ['https://example.com', '/proxy', 'http://image.novelai.net', 'https://image.novelai.net/proxy']) {
        assert.throws(() => resolveNovelAIAccountProbe(imageApi), /自定义/);
    }
});
