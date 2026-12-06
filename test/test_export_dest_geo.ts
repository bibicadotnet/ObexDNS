/**
 * @file test_export_dest_geo.ts
 * @description Rows written with a local mmdb have an empty dest_geoip; Log Details and Export rebuild the same slim
 * JSON from the first public IP of `answer` (rebuildDestGeo), once per distinct IP.
 */
import assert from "node:assert";
import { rebuildDestGeo } from "../src/api/profiles/logs";
import { setLocalGeoProvider } from "../src/utils/geoip";

let lookups = 0;
setLocalGeoProvider({
  isReady: () => true,
  lookup: (ip: string) => {
    lookups++;
    return { ip, country_code: "VN", country: "Vietnam", isp: "X", org: "X", continent_code: "AS", timezone: "Asia/Bangkok",
      latitude: 16.16666, longitude: 107.83333, as: "AS1 TEST" } as any;
  }
} as any);

(async () => {
  const cache = new Map<string, string>();
  const a = await rebuildDestGeo("cname.example.com, 192.168.1.1, 8.8.8.8, 1.1.1.1", cache);
  assert.deepStrictEqual(JSON.parse(a), { continent_code: "AS", timezone: "Asia/Bangkok", latitude: 16.1667, longitude: 107.8333, as: "AS1 TEST" });
  assert.strictEqual(lookups, 1, "first public IP only (private and CNAME skipped)");
  assert.strictEqual(await rebuildDestGeo("8.8.8.8", cache), a);
  assert.strictEqual(lookups, 1, "same IP served from the request cache");
  assert.strictEqual(await rebuildDestGeo("cname.example.com", cache), "", "no IP, nothing to rebuild");
  assert.strictEqual(await rebuildDestGeo("", cache), "");
  assert.strictEqual(await rebuildDestGeo(null, cache), "");
  console.log("PASS test_export_dest_geo");
})().catch((e) => { console.error(e); process.exit(1); });
