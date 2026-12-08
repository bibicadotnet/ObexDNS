/**
 * @file test_mark_table.ts
 * @description Unit & stress tests for SlabMarkTable (lazy slabs, Clock eviction, tombstone rehash, resize, profile clear).
 */
import assert from "node:assert";
import { SlabMarkTable } from "../src/pipeline/markTable";

// 1. Slab growth & Clock eviction keeps hot entries and evicts cold ones
{
  const t = new SlabMarkTable({ maxEntries: 100, withFingerprint: true });
  for (let i = 0; i < 100; i++) {
    const c = t.claimPass("p1", "ap1", "A", `cold${i}.example`, `fp${i}`, 1000 + i);
    assert.strictEqual(c.duplicate, false);
  }
  assert.strictEqual(t.size, 100);

  // Touch first 10 entries to mark them referenced (clock bit = 1)
  for (let i = 0; i < 10; i++) {
    const c = t.claimPass("p1", "ap1", "A", `cold${i}.example`, `fp${i}`, 2000 + i);
    assert.strictEqual(c.duplicate, true);
  }

  // Insert 20 new entries; size stays capped at 100 and hot entries survive
  for (let i = 0; i < 20; i++) {
    const c = t.claimPass("p1", "ap1", "A", `new${i}.example`, `nfp${i}`, 3000 + i);
    assert.strictEqual(c.duplicate, false);
  }
  assert.strictEqual(t.size, 100);

  for (let i = 0; i < 10; i++) {
    const c = t.claimPass("p1", "ap1", "A", `cold${i}.example`, `fp${i}`, 4000 + i);
    assert.strictEqual(c.duplicate, true, `hot entry cold${i} survived Clock eviction`);
  }
  console.log("ok  Clock eviction preserves hot entries at cap");
}

// 2. Heavy delete/insert churn triggers tombstone rehash cleanly without losing data or leaking size
{
  const t = new SlabMarkTable({ maxEntries: 500, withFingerprint: false });
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 400; i++) {
      t.setMark("p1", `d${round}-${i}.example`, 100 + i);
    }
    for (let i = 0; i < 400; i++) {
      assert.strictEqual(t.has("p1", `d${round}-${i}.example`), true);
      assert.strictEqual(t.delete("p1", `d${round}-${i}.example`), true);
    }
    assert.strictEqual(t.size, 0);
  }
  console.log("ok  tombstone churn and rehash keep size accurate");
}

// 3. setMaxEntries shrinks live table cleanly and preserves profile mapping for clearFor
{
  const t = new SlabMarkTable({ maxEntries: 1000, withFingerprint: true });
  for (let i = 0; i < 600; i++) {
    t.claimPass("p1", undefined, "A", `s${i}.example`, "fp", 100 + i);
  }
  for (let i = 0; i < 50; i++) {
    t.claimPass("p2", undefined, "A", `q${i}.example`, "fp", 800 + i);
  }
  assert.strictEqual(t.size, 650);
  t.setMaxEntries(300);
  assert.strictEqual(t.size, 300);
  t.claimPass("p1", undefined, "A", "extra.example", "fp", 900);
  assert.strictEqual(t.size, 300);
  t.clearFor(["p2"]);
  assert.strictEqual(t.size, 250, "clearFor removes p2 entries after live shrink");
  t.clearFor(["p1"]);
  assert.strictEqual(t.size, 0, "clearFor removes remaining p1 entries after live shrink");

  // Shrinking an emptied table (allocatedSlots > next while activeCount === 0) must reset free list & cap
  const tEmpty = new SlabMarkTable({ maxEntries: 1000, withFingerprint: false });
  for (let i = 0; i < 500; i++) tEmpty.setMark("p1", `e${i}.example`, 100);
  for (let i = 0; i < 500; i++) tEmpty.delete("p1", `e${i}.example`);
  assert.strictEqual(tEmpty.size, 0);
  tEmpty.setMaxEntries(100);
  for (let i = 0; i < 600; i++) tEmpty.setMark("p1", `f${i}.example`, 200);
  assert.strictEqual(tEmpty.size, 100, "emptied table honors new lower cap of 100");
  console.log("ok  setMaxEntries shrinks live and emptied tables cleanly");
}

// 4. Scale test across multiple 1024-slot slabs (50,000 entries)
{
  const t = new SlabMarkTable({ maxEntries: 50000, withFingerprint: true });
  for (let i = 0; i < 50000; i++) {
    const c = t.claimPass(i % 2 === 0 ? "p1" : "p2", "ap", "A", `host${i}.example`, `fp${i % 7}`, 1000 + (i % 500));
    assert.strictEqual(c.duplicate, false);
  }
  assert.strictEqual(t.size, 50000);
  assert.strictEqual(t.claimPass("p1", "ap", "A", "HOST0.EXAMPLE", "fp0", 2000).duplicate, true);
  t.clearFor(["p1"], 1250);
  assert.ok(t.size < 50000 && t.size > 25000, `partial clear removed old p1 entries (${t.size} left)`);
  t.clearFor(["p2"]);
  assert.ok(t.size <= 25000, `full clear removed all p2 entries (${t.size} left)`);
  console.log("ok  50,000-entry multi-slab scale + partial/full profile clear");
}

// 5. All-hot bounded Clock eviction + backward-shift cluster integrity
{
  const t = new SlabMarkTable({ maxEntries: 300, withFingerprint: false });
  for (let i = 0; i < 300; i++) t.setMark("p1", `hot${i}.example`, 100);
  for (let i = 0; i < 300; i++) assert.strictEqual(t.has("p1", `hot${i}.example`), true);
  for (let i = 0; i < 50; i++) t.setMark("p1", `extra${i}.example`, 200);
  assert.strictEqual(t.size, 300);
  for (let i = 0; i < 50; i++) assert.strictEqual(t.has("p1", `extra${i}.example`), true);

  const t2 = new SlabMarkTable({ maxEntries: 2500, withFingerprint: false });
  for (let i = 0; i < 2000; i++) t2.setMark("p1", `c${i}.example`, 100);
  for (let i = 0; i < 2000; i += 2) assert.strictEqual(t2.delete("p1", `c${i}.example`), true);
  assert.strictEqual(t2.size, 1000);
  for (let i = 1; i < 2000; i += 2) assert.strictEqual(t2.has("p1", `c${i}.example`), true, `odd c${i} survived backward-shift`);
  for (let i = 0; i < 2000; i += 2) assert.strictEqual(t2.has("p1", `c${i}.example`), false);
  console.log("ok  bounded Clock + backward-shift deletion keep clusters intact");
}

// 6. Single-pass clearFor(cutoffsMap) applies per-profile cutoffs in one scan
{
  const t = new SlabMarkTable({ maxEntries: 100, withFingerprint: false });
  t.setMark("p1", "a1.example", 100);
  t.setMark("p1", "a2.example", 200);
  t.setMark("p2", "b1.example", 300);
  t.setMark("p2", "b2.example", 400);
  t.setMark("p3", "c1.example", 50);

  t.clearFor({ p1: 150, p2: 350, pMissing: 999 });
  assert.strictEqual(t.has("p1", "a1.example"), false, "p1 < 150 cleared");
  assert.strictEqual(t.has("p1", "a2.example"), true, "p1 >= 150 kept");
  assert.strictEqual(t.has("p2", "b1.example"), false, "p2 < 350 cleared");
  assert.strictEqual(t.has("p2", "b2.example"), true, "p2 >= 350 kept");
  assert.strictEqual(t.has("p3", "c1.example"), true, "unlisted profile p3 kept");
  assert.strictEqual(t.size, 3);
  console.log("ok  single-pass clearFor(cutoffs) applies per-profile cutoffs accurately");
}

console.log(">>> [PASS] SlabMarkTable");
