import assert from 'node:assert/strict';
import { convertClashToLoon } from '../src/converter.js';
import { parseLoonConfig } from '../src/base-merge.js';
import worker from '../src/index.js';

function getSection(configText, name) {
  const parsed = parseLoonConfig(configText);
  const section = parsed.sections.find(s => s.name.toLowerCase() === name.toLowerCase());
  assert.ok(section, `missing section [${name}]`);
  return section.lines;
}

const clash = {
  proxies: [
    { name: 'Node-A', type: 'trojan', server: 'a.example.com', port: 443, password: 'pw-a', sni: 'a.example.com', udp: true },
    { name: 'Node-B', type: 'trojan', server: 'b.example.com', port: 443, password: 'pw-b', sni: 'b.example.com', udp: true }
  ],
  'proxy-groups': [
    { name: 'Main Proxy', type: 'select', proxies: ['Node-A', 'Node-B'] },
    { name: 'Fallback', type: 'select', proxies: ['Main Proxy', 'DIRECT'] }
  ],
  'rule-providers': {
    ads: { type: 'inline', behavior: 'domain', payload: ['ads.example.org'] },
    cn: { type: 'inline', behavior: 'domain', payload: ['cn.example.org'] }
  },
  rules: [
    'RULE-SET,ads,REJECT',
    'DOMAIN-KEYWORD,corp-alpha,DIRECT',
    'DOMAIN-KEYWORD,corp-beta,DIRECT',
    'DOMAIN,direct-1.example.com,DIRECT',
    'DOMAIN,direct-2.example.com,DIRECT',
    'DOMAIN,worker.example.test,Main Proxy',
    'DOMAIN-SUFFIX,service.example.net,Main Proxy',
    'RULE-SET,cn,DIRECT',
    'DOMAIN,solo.example.org,DIRECT',
    'MATCH,Fallback'
  ]
};

// 1. Converter: inline rule coalescing preserves exact rule order and chunks safely
const conv = convertClashToLoon(clash, {
  baseUrl: 'https://worker.example.test',
  token: 'TEST_TOKEN',
  powerProfile: 'balanced',
  controlPlanePolicy: 'Main Proxy'
});

const ruleLines = getSection(conv.config, 'Rule').filter(Boolean);
assert.deepEqual(ruleLines, [
  'DOMAIN,worker.example.test,Main Proxy',
  'FINAL,Fallback'
]);
assert.equal(conv.stats.controlPlanePolicy, 'Main Proxy');
assert.equal(conv.stats.controlPlaneRules, 1);
assert.equal(conv.stats.controlPlaneSelfHost, 'worker.example.test');
assert.equal(conv.stats.inlineRulesTotal, 7);
assert.equal(conv.stats.coalescedInlineBatches, 2);

const rrLines = getSection(conv.config, 'Remote Rule').filter(Boolean);
assert.equal(rrLines.length, 5, '10 rules -> 2 rule-sets + 2 coalesced inline batches + 1 single inline');
assert.ok(rrLines[0].includes('/rule/ads?'));
assert.ok(rrLines[1].includes('/inline/1-4?') && rrLines[1].includes(', policy=DIRECT, tag=inline-1-4, enabled=true'));
assert.ok(rrLines[2].includes('/inline/5-6?') && rrLines[2].includes(', policy=Main Proxy, tag=inline-5-6, enabled=true'));
assert.ok(rrLines[3].includes('/rule/cn?'));
assert.ok(rrLines[4].includes('/inline/8?') && rrLines[4].includes(', policy=DIRECT, tag=inline-8, enabled=true'));
assert.ok(!rrLines[1].split(', policy=')[0].includes(','), 'encoded batch URL must not contain raw commas');

// 2. Deduplicate selfHost when already listed as =selfHost in controlPlaneDomains
const convDedup = convertClashToLoon(clash, {
  baseUrl: 'https://worker.example.test',
  token: 'TEST_TOKEN',
  controlPlanePolicy: 'Main Proxy',
  controlPlaneDomains: ['=worker.example.test', 'assets.example.org']
});
const dedupRuleLines = getSection(convDedup.config, 'Rule').filter(Boolean);
assert.deepEqual(dedupRuleLines, [
  'DOMAIN,worker.example.test,Main Proxy',
  'DOMAIN-SUFFIX,assets.example.org,Main Proxy',
  'FINAL,Fallback'
]);
assert.equal(convDedup.stats.controlPlaneRules, 2);

// 3. Oversized contiguous inline run splits cleanly at max 32 rules per batch
const manyInlineClash = {
  ...clash,
  rules: [
    ...Array.from({ length: 40 }, (_, i) => `DOMAIN,h${i}.example.com,DIRECT`),
    'MATCH,Fallback'
  ]
};
const convChunked = convertClashToLoon(manyInlineClash, {
  baseUrl: 'https://worker.example.test',
  token: 'TEST_TOKEN'
});
const chunkedRR = getSection(convChunked.config, 'Remote Rule').filter(Boolean);
assert.equal(chunkedRR.length, 2);
assert.ok(chunkedRR[0].includes('/inline/0-31?') && chunkedRR[0].includes('tag=inline-0-31'));
assert.ok(chunkedRR[1].includes('/inline/32-39?') && chunkedRR[1].includes('tag=inline-32-39'));

// 4. Worker end-to-end: CONTROL_PLANE_POLICY disables [General] self-bypass and routes selfHost via [Rule]
globalThis.fetch = async url => {
  if (String(url) !== 'https://source.example/sub') throw new Error('Unexpected fetch: ' + url);
  return new Response(JSON.stringify(clash), { status: 200, headers: { 'content-type': 'text/yaml' } });
};
const edgeCache = new Map();
globalThis.caches = {
  default: {
    match: async req => edgeCache.get(req.url)?.clone() || null,
    put: async (req, res) => { edgeCache.set(req.url, res.clone()); }
  }
};
const ctx = { waitUntil: p => { Promise.resolve(p).catch(() => {}); } };

const envWithCp = {
  CLASH_URL: 'https://source.example/sub',
  ACCESS_TOKEN: 'TEST_TOKEN',
  CACHE_TTL: '0',
  RULE_CACHE_TTL: '0',
  CONTROL_PLANE_POLICY: 'Main Proxy'
};
const loonCpRes = await worker.fetch(new Request('https://worker.example.test/loon?token=TEST_TOKEN'), envWithCp, ctx);
assert.equal(loonCpRes.status, 200);
const loonCpText = await loonCpRes.text();
const genCpText = getSection(loonCpText, 'General').join('\n');
assert.ok(!genCpText.includes('worker.example.test'), 'selfHost must NOT be in [General] skip-proxy/bypass-tun/real-ip when CONTROL_PLANE_POLICY is active');
assert.ok(getSection(loonCpText, 'Rule').includes('DOMAIN,worker.example.test,Main Proxy'));

const statusCpRes = await worker.fetch(new Request('https://worker.example.test/status?token=TEST_TOKEN'), envWithCp, ctx);
assert.equal(statusCpRes.status, 200);
const statusCp = await statusCpRes.json();
assert.equal(statusCp.stats.merge.selfHostBypass, false);
assert.equal(statusCp.stats.controlPlaneSelfHost, 'worker.example.test');
assert.equal(statusCp.stats.coalescedInlineBatches, 2);

// 5. Legacy mode (no CONTROL_PLANE_POLICY): keeps [General] selfHost bypass
const envNoCp = {
  CLASH_URL: 'https://source.example/sub',
  ACCESS_TOKEN: 'TEST_TOKEN',
  CACHE_TTL: '0',
  RULE_CACHE_TTL: '0'
};
const loonLegacyRes = await worker.fetch(new Request('https://worker.example.test/loon?token=TEST_TOKEN'), envNoCp, ctx);
assert.equal(loonLegacyRes.status, 200);
const loonLegacyText = await loonLegacyRes.text();
const genLegacyText = getSection(loonLegacyText, 'General').join('\n');
assert.ok(genLegacyText.includes('worker.example.test'), 'legacy mode without CONTROL_PLANE_POLICY keeps selfHost bypass');

// 6. Worker /inline HTTP handler: supports both new batch (/inline/1-4?rules=...) and legacy single (/inline/8?rule=...)
const batchUrl = rrLines[1].split(', policy=')[0];
const batchRes = await worker.fetch(new Request(batchUrl), envWithCp, ctx);
assert.equal(batchRes.status, 200);
assert.equal(
  await batchRes.text(),
  'DOMAIN-KEYWORD,corp-alpha\nDOMAIN-KEYWORD,corp-beta\nDOMAIN,direct-1.example.com\nDOMAIN,direct-2.example.com\n'
);

const singleUrl = rrLines[4].split(', policy=')[0];
const singleRes = await worker.fetch(new Request(singleUrl), envWithCp, ctx);
assert.equal(singleRes.status, 200);
assert.equal(await singleRes.text(), 'DOMAIN,solo.example.org\n');

const unauthBatch = await worker.fetch(new Request('https://worker.example.test/inline/1-4?rules=DOMAIN,a.example.com'), envWithCp, ctx);
assert.equal(unauthBatch.status, 401);

const missingPayload = await worker.fetch(new Request('https://worker.example.test/inline/1-4?token=TEST_TOKEN'), envWithCp, ctx);
assert.equal(missingPayload.status, 400);

console.log(JSON.stringify({
  ok: true,
  controlPlaneSelfHostRouted: true,
  generalSelfBypassDisabledWhenControlPlaneActive: true,
  legacySelfBypassPreserved: true,
  inlineBatchesVerified: true,
  legacySingleInlineBackwardCompat: true
}, null, 2));
