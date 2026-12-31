import assert from 'node:assert/strict';
import { convertClashToLoon } from '../src/converter.js';

const names = [
  'HK-01 0.20x',
  'SG-01 0.2x',
  'JP-01 0.2x',
  'TW-01 0.2x',
  'US-01 0.2x',
  'Tokyo-Edge-01 0.1x | ISP'
];

const proxies = names.map((name, index) => ({
  name,
  type: 'trojan',
  server: `node${index + 1}.example.com`,
  port: 443,
  password: `password-${index + 1}`,
  sni: 'example.com',
  udp: true
}));

const clash = {
  proxies,
  'proxy-groups': [
    { name: 'Main Proxy', type: 'select', proxies: ['Auto', 'Low Rate', 'Budget', ...names] },
    { name: 'Auto', type: 'url-test', proxies: names, url: 'https://www.gstatic.com/generate_204', interval: 300 },
    { name: 'Budget', type: 'url-test', proxies: names.slice(0, 5), url: 'https://www.gstatic.com/generate_204', interval: 300 },
    { name: 'Low Rate', type: 'url-test', proxies: names, url: 'https://www.gstatic.com/generate_204', interval: 300 }
  ],
  'rule-providers': {},
  rules: ['MATCH,Main Proxy']
};

const out = convertClashToLoon(clash, {
  baseUrl: 'https://example.workers.dev',
  token: 'TEST_TOKEN',
  powerProfile: 'battery'
});

assert.ok(out.config.includes('[Remote Proxy]'));
assert.ok(out.config.includes('[Remote Filter]'));
assert.equal(out.stats.nodeDelivery, 'remote-proxy');
assert.ok(out.stats.remoteFilters > 0);

for (const name of names) {
  assert.ok(out.nodes.includes(`${name} = trojan,`), `/nodes lost linked node: ${name}`);
  assert.ok(!out.config.includes(`${name} = trojan,`), `main config unexpectedly inlined node: ${name}`);
}

const selectLine = out.config.split('\n').find(v => v.startsWith('Main Proxy = select,'));
assert.ok(selectLine?.startsWith('Main Proxy = select,Auto,Low Rate,Budget,C2L_AllNodes'));

for (const groupName of ['Auto', 'Budget', 'Low Rate']) {
  const line = out.config.split('\n').find(v => v.startsWith(`${groupName} = `));
  assert.ok(line, `missing group: ${groupName}`);
  const expectedFilter = groupName === 'Budget' ? 'C2L_NodeSet_' : 'C2L_AllNodes';
  assert.ok(line.includes(expectedFilter), `group ${groupName} must consume linked nodes through ${expectedFilter}`);
  for (const name of names) assert.ok(!line.includes(name), `group ${groupName} must not reference remote node names directly`);
}

const remoteFilters = out.config.split('\n').filter(line => /^(?:C2L_AllNodes|C2L_NodeExcl_|C2L_NodeSet_)/.test(line));
assert.equal(remoteFilters.length, out.stats.remoteFilters);
for (const line of remoteFilters) {
  assert.match(line, /^(?:C2L_AllNodes|C2L_NodeExcl_[a-f0-9]+|C2L_NodeSet_[a-f0-9]+_\d+) = NameRegex,C2L_Nodes,FilterKey="/);
}

assert.equal(out.stats.powerProfile, 'battery');

console.log(JSON.stringify({
  ok: true,
  remoteFilters: out.stats.remoteFilters,
  powerProfile: out.stats.powerProfile,
  linkedNodes: true
}, null, 2));
