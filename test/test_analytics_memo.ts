import assert from 'node:assert';
import { memoAnalytics, invalidateAnalyticsMemo } from '../src/utils/analyticsMemo';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main() {
  let runs = 0;
  const slow = async () => { runs++; await sleep(60); return { n: runs }; };

  // single-flight: concurrent identical requests share one computation
  const [a, b, c] = await Promise.all([
    memoAnalytics('analytics:p1:1h:x', 0, slow),
    memoAnalytics('analytics:p1:1h:x', 0, slow),
    memoAnalytics('analytics:p1:1h:x', 0, slow)
  ]);
  assert.strictEqual(runs, 1);
  assert.deepStrictEqual([a.status, b.status, c.status].sort(), ['JOIN', 'JOIN', 'MISS']);
  // ttl 0 keeps nothing
  assert.strictEqual((await memoAnalytics('analytics:p1:1h:x', 0, slow)).status, 'MISS');
  assert.strictEqual(runs, 2);

  // ttl cache
  runs = 0;
  assert.strictEqual((await memoAnalytics('analytics:p1:24h:y', 200, slow)).status, 'MISS');
  assert.strictEqual((await memoAnalytics('analytics:p1:24h:y', 200, slow)).status, 'HIT');
  assert.strictEqual(runs, 1);
  // manual refresh bypasses but replaces
  const fresh = await memoAnalytics('analytics:p1:24h:y', 200, slow, true);
  assert.strictEqual(fresh.status, 'MISS');
  assert.strictEqual(runs, 2);
  assert.strictEqual((await memoAnalytics('analytics:p1:24h:y', 200, slow)).value.n, 2);
  // expiry
  await sleep(220);
  assert.strictEqual((await memoAnalytics('analytics:p1:24h:y', 200, slow)).status, 'MISS');

  // invalidation is per profile
  await memoAnalytics('analytics_sub:p2:top:z', 5000, slow);
  await memoAnalytics('analytics_sub:p3:top:z', 5000, slow);
  invalidateAnalyticsMemo('p2');
  assert.strictEqual((await memoAnalytics('analytics_sub:p2:top:z', 5000, slow)).status, 'MISS');
  assert.strictEqual((await memoAnalytics('analytics_sub:p3:top:z', 5000, slow)).status, 'HIT');

  // failures are not cached and are shared only while running
  let calls = 0;
  const boom = async () => { calls++; await sleep(20); throw new Error('db down'); };
  await assert.rejects(Promise.all([memoAnalytics('analytics:p4:k', 1000, boom), memoAnalytics('analytics:p4:k', 1000, boom)]), /db down/);
  assert.strictEqual(calls, 1);
  assert.strictEqual((await memoAnalytics('analytics:p4:k', 1000, async () => 'ok')).status, 'MISS');

  console.log('test_analytics_memo: OK');
}
main().catch((e) => { console.error(e); process.exit(1); });
