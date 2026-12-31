import assert from 'node:assert/strict';
import { convertClashToLoon } from '../src/converter.js';

function parseFilters(config) {
  const map = new Map();
  let section = '';
  for (const line of config.split('\n')) {
    if (line.startsWith('[')) {
      section = line.trim();
      continue;
    }
    if (section === '[Remote Filter]' && line.trim()) {
      const m = line.match(/^([^=]+?)\s*=\s*NameRegex,([^,]+),FilterKey="((?:\\.|[^"])*)"$/);
      assert.ok(m, `Unexpected filter line: ${line}`);
      const regexSrc = m[3].replace(/\\"/g, '"');
      map.set(m[1].trim(), { source: m[2].trim(), regex: new RegExp(regexSrc), raw: line });
    }
  }
  return map;
}

function parseGroups(config) {
  const map = new Map();
  let section = '';
  for (const line of config.split('\n')) {
    if (line.startsWith('[')) {
      section = line.trim();
      continue;
    }
    if (section === '[Proxy Group]' && line.trim() && !line.startsWith('#')) {
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const name = line.slice(0, idx).trim();
      const items = line.slice(idx + 1).split(',').map(s => s.trim()).slice(1).filter(x => !x.includes('='));
      map.set(name, items);
    }
  }
  return map;
}

function expandGroup(groupName, groups, filters, nodeNames) {
  const out = [];
  for (const item of groups.get(groupName)) {
    if (filters.has(item)) {
      const { regex } = filters.get(item);
      for (const name of nodeNames) {
        if (regex.test(name)) out.push(name);
      }
    } else {
      out.push(item);
    }
  }
  return out;
}

// 1. Full-set + pinned-head complement + auto-group complement
const selfNodes = [
  'DE-Direct (a|b)',
  'ES-Relay [v2]',
  'JP-Direct.01',
  'KR-Direct+443'
];
const poolNodes = Array.from({ length: 20 }, (_, i) => `Pool-${String(i + 1).padStart(2, '0')} | 0.1x`);
const allNames = [...selfNodes, ...poolNodes];

const proxies = allNames.map((name, idx) => ({
  name,
  type: 'trojan',
  server: `n${idx}.example.com`,
  port: 443,
  password: `pw-${idx}`,
  sni: 'example.com',
  udp: true
}));

const clash = {
  proxies,
  'proxy-groups': [
    { name: 'Main Select', type: 'select', proxies: ['Auto', 'DIRECT', 'REJECT', ...allNames] },
    { name: 'Auto', type: 'fallback', proxies: poolNodes, url: 'https://www.gstatic.com/generate_204', interval: 300 },
    {
      name: 'AI Service',
      type: 'select',
      proxies: ['ES-Relay [v2]', 'DE-Direct (a|b)', 'Main Select', 'Auto', 'DIRECT', 'REJECT', ...allNames.filter(n => n !== 'ES-Relay [v2]' && n !== 'DE-Direct (a|b)')]
    }
  ],
  'rule-providers': {},
  rules: ['MATCH,Main Select']
};

const out = convertClashToLoon(clash, {
  baseUrl: 'https://example.workers.dev',
  token: 'TEST_TOKEN',
  powerProfile: 'balanced'
});

const filters = parseFilters(out.config);
const groups = parseGroups(out.config);

assert.ok(filters.has('C2L_AllNodes'), 'Full-set group should emit C2L_AllNodes');
assert.equal(filters.get('C2L_AllNodes').raw, 'C2L_AllNodes = NameRegex,C2L_Nodes,FilterKey=".+"');
const exclFilters = [...filters.keys()].filter(k => k.startsWith('C2L_NodeExcl_'));
assert.equal(exclFilters.length, 2, 'Auto and AI Service should each emit one complement exclusion filter');
assert.equal(filters.size, 5, 'Expected C2L_AllNodes + 2 exclusions + 2 pinned single-node filters');

// Exact current membership & order
assert.deepEqual(expandGroup('Main Select', groups, filters, allNames), ['Auto', 'DIRECT', 'REJECT', ...allNames]);
assert.deepEqual(expandGroup('Auto', groups, filters, allNames), poolNodes);
assert.deepEqual(
  expandGroup('AI Service', groups, filters, allNames),
  ['ES-Relay [v2]', 'DE-Direct (a|b)', 'Main Select', 'Auto', 'DIRECT', 'REJECT', ...allNames.filter(n => n !== 'ES-Relay [v2]' && n !== 'DE-Direct (a|b)')]
);

// Future /nodes-only refresh without re-downloading /loon
const futureNames = [...allNames, 'SG-New-2027', 'KR-Backup-02'];
const futureMain = expandGroup('Main Select', groups, filters, futureNames);
assert.ok(futureMain.includes('SG-New-2027'));
assert.ok(futureMain.includes('KR-Backup-02'));

const futureAI = expandGroup('AI Service', groups, filters, futureNames);
assert.equal(futureAI[0], 'ES-Relay [v2]');
assert.equal(futureAI[1], 'DE-Direct (a|b)');
assert.equal(futureAI.filter(n => n === 'ES-Relay [v2]').length, 1);
assert.equal(futureAI.filter(n => n === 'DE-Direct (a|b)').length, 1);
assert.ok(futureAI.includes('SG-New-2027'));
assert.ok(futureAI.includes('KR-Backup-02'));

const futureAuto = expandGroup('Auto', groups, filters, futureNames);
for (const s of selfNodes) assert.ok(!futureAuto.includes(s), `Excluded node leaked into Auto: ${s}`);
assert.ok(futureAuto.includes('SG-New-2027'));

// 2. dialer-proxy landing node must NOT leak via C2L_AllNodes
const chainClash = {
  proxies: [
    ...Array.from({ length: 10 }, (_, i) => ({
      name: `Regular-${i}`,
      type: 'socks5',
      server: '198.51.100.1',
      port: 2000 + i
    })),
    {
      name: 'ChainExit',
      type: 'socks5',
      server: '198.51.100.2',
      port: 3000,
      'dialer-proxy': 'Regular-0'
    }
  ],
  'proxy-groups': [
    { name: 'AllRegular', type: 'select', proxies: Array.from({ length: 10 }, (_, i) => `Regular-${i}`) }
  ],
  'rule-providers': {},
  rules: ['MATCH,AllRegular']
};
const chainOut = convertClashToLoon(chainClash, {
  baseUrl: 'https://example.workers.dev',
  token: 'TEST_TOKEN'
});
const chainFilters = parseFilters(chainOut.config);
const chainGroups = parseGroups(chainOut.config);
const chainAllNodes = chainOut.nodeEntries.map(e => e.name);
assert.ok(!chainFilters.has('C2L_AllNodes'), 'Must not emit bare C2L_AllNodes when /nodes contains landing nodes');
const expandedRegular = expandGroup('AllRegular', chainGroups, chainFilters, chainAllNodes);
assert.equal(expandedRegular.length, 10);
assert.ok(!expandedRegular.some(n => n.includes('落地')), 'Landing node must never leak into ordinary group');

// 3. Single-node subscription stays exact match
const singleOut = convertClashToLoon({
  proxies: [{ name: 'OnlyOne', type: 'socks5', server: '198.51.100.1', port: 1080 }],
  'proxy-groups': [{ name: 'Single', type: 'select', proxies: ['OnlyOne'] }],
  'rule-providers': {},
  rules: ['MATCH,Single']
}, { baseUrl: 'https://example.workers.dev', token: 'TEST_TOKEN' });
const singleFilters = parseFilters(singleOut.config);
assert.ok(!singleFilters.has('C2L_AllNodes'), 'Single-node group must remain exact match');

// 4. compact=off still emits per-node exact C2L_NodeSet_ filters
const exactOut = convertClashToLoon(clash, {
  baseUrl: 'https://example.workers.dev',
  token: 'TEST_TOKEN',
  groupCompaction: false
});
const exactFilters = parseFilters(exactOut.config);
assert.ok(!exactFilters.has('C2L_AllNodes'));
assert.equal([...exactFilters.keys()].filter(k => k.startsWith('C2L_NodeExcl_')).length, 0);

console.log(JSON.stringify({
  ok: true,
  filters: [...filters.keys()],
  futureNodesAutoIncluded: true,
  landingNodeIsolated: true,
  singleNodeExact: true,
  compactOffExact: true
}, null, 2));
