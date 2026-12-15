import assert from 'node:assert/strict';
import test from 'node:test';
import { AnimationCache } from '../scene3d/animation.js';

const one = 0x02000131, two = 0x020002D7, three = 0x02000130;

test('prepare default records without requesting any poses or duplicating setup IDs', async () => {
    const cache = new AnimationCache();
    const requests = [];
    let closed = 0;
    async function batch(ids, recordsOnly) {
        assert.ok(ids instanceof Uint32Array);
        assert.equal(recordsOnly,true);
        requests.push([...ids]);
        await Promise.resolve();
        return {len:0, payloadAt: () => assert.fail('empty batch'), free:() => closed++};
    }
    const [first, again, extra] = await Promise.all([
        cache.getBatch([two,one,two,0],batch),
        cache.getBatch([one,two],batch),
        cache.getBatch([two,three],batch),
    ]);
    assert.deepEqual(requests, [[one,two],[three]]);
    assert.deepEqual(first, {prewarmedCount:2,skippedCount:0});
    assert.deepEqual(again, {prewarmedCount:0,skippedCount:2});
    assert.deepEqual(extra, {prewarmedCount:1,skippedCount:1});
    assert.equal(cache.entries.size, 0);
    assert.equal(closed, 2);
});

test('a legacy module can return complete poses, including a missing setup', async () => {
    const cache = new AnimationCache();
    const released=[];
    await cache.getBatch([one,two,three], async ids => ({
        len: ids.length,
        payloadAt: i => i===1 ? null : {free() {released.push(i);}},
        free() {released.push('batch');},
    }));
    assert.deepEqual(released,[0,2,'batch']);
});

test('a failed warm can retry without poisoning the other entries', async () => {
    const cache = new AnimationCache();
    const seen=[];
    const ok = async ids => {seen.push([...ids]);return {len:0, free(){}};};
    await cache.getBatch([one],ok);
    await assert.rejects(cache.getBatch([one,two],async () => {throw Error('retry');}),/retry/);
    assert.deepEqual(await cache.getBatch([two,one],ok),{prewarmedCount:1,skippedCount:1});
    assert.deepEqual(seen, [[one],[two]]);
});
