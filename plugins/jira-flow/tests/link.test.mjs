import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  JiraClient,
  JiraService,
  normalizeProfile,
  resolveIssueLink,
  jsonWrite,
} from '../dist/test-exports.js';

const execFileAsync = promisify(execFile);
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const sampleTypes = [
  { id: '10405', name: 'Agile Hive Link', inward: 'Parent of', outward: 'Child of' },
  { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' },
];

function fixture(options = {}) {
  const profile = normalizeProfile({
    id: 'test',
    host: 'https://jira.example.test',
    projectKeys: options.projects || ['PDSTDTTA'],
    allowWrites: options.writable !== false,
    credentialStore: 'environment',
  });
  const state = {
    writes: [],
    reads: [],
    types: options.types ?? sampleTypes,
    linksByKey: new Map(
      Object.entries(options.linksByKey || {}).map(([k, v]) => [k, structuredClone(v)]),
    ),
    failPost: options.failPost || false,
  };
  const client = new JiraClient(profile, { kind: 'bearer', secret: 'fixture-only' }, async (url, init) => {
    const u = new URL(url);
    const endpoint = u.pathname.replace('/rest/api/2/', '');
    if (endpoint === 'issueLink' && init?.method === 'POST') {
      const payload = JSON.parse(init.body);
      state.writes.push(payload);
      if (state.failPost) return json({ errorMessages: ['暂时不可用'] }, 503);
      const matchedType = state.types.find((t) => t.name === payload.type?.name);
      const inKey = payload.inwardIssue?.key;
      const outKey = payload.outwardIssue?.key;
      const existing = state.linksByKey.get(inKey) || [];
      existing.push({
        id: String(1000 + state.writes.length),
        type: matchedType,
        outwardIssue: {
          key: outKey,
          fields: { summary: `${outKey} summary` },
        },
      });
      state.linksByKey.set(inKey, existing);
      return new Response(null, { status: 201 });
    }
    state.reads.push(endpoint);
    if (endpoint === 'issueLinkType') {
      return json(options.invalidTypes ? { unexpected: true } : { issueLinkTypes: state.types });
    }
    const issueMatch = endpoint.match(/^issue\/([^/?]+)$/);
    if (issueMatch) {
      const key = issueMatch[1];
      return json({
        id: '41344',
        key,
        fields: {
          project: { key: key.replace(/-\d+$/, '') },
          summary: `${key} summary`,
          issuetype: { name: 'Story' },
          status: { id: '10100', name: 'To Do 待办', statusCategory: { key: 'new' } },
          updated: '2026-12-07T10:00:00.000+0800',
          attachment: [],
          issuelinks: state.linksByKey.get(key) || [],
        },
      });
    }
    throw new Error(`Unexpected fixture request ${endpoint}`);
  });
  return { client, profile, state };
}

async function withHome(run) {
  await mkdir(path.resolve('.task-temp'), { recursive: true });
  const temp = await mkdtemp(path.resolve('.task-temp', 'link-test-'));
  const old = process.env.JIRA_FLOW_HOME;
  process.env.JIRA_FLOW_HOME = temp;
  try {
    await run(temp);
  } finally {
    if (old === undefined) delete process.env.JIRA_FLOW_HOME;
    else process.env.JIRA_FLOW_HOME = old;
    assert.ok(temp.startsWith(path.resolve('.task-temp') + path.sep));
    await rm(temp, { recursive: true, force: true });
  }
}

test('link-types returns normalized issue link types and rejects malformed responses', async () => {
  const f = fixture();
  const list = await f.client.linkTypes();
  assert.deepEqual(list, sampleTypes);
  const service = new JiraService();
  service.client = async () => f.client;
  try {
    const viaService = await service.execute('link-types', { profile: 'test' });
    assert.deepEqual(viaService, sampleTypes);
  } finally {
    service.dispose();
  }
  const bad = fixture({ invalidTypes: true });
  await assert.rejects(() => bad.client.linkTypes(), /链接类型响应无效/);
});

test('resolveIssueLink maps relation and direction accurately and rejects ambiguous or conflicting inputs', () => {
  const child = resolveIssueLink(sampleTypes, 'PDSTDTTA-15446', 'PRDAPD-767', { relation: 'child of' });
  assert.equal(child.type.name, 'Agile Hive Link');
  assert.equal(child.direction, 'outward');
  assert.equal(child.relation, 'Child of');
  assert.deepEqual(child.inwardIssue, { key: 'PDSTDTTA-15446' });
  assert.deepEqual(child.outwardIssue, { key: 'PRDAPD-767' });

  const parent = resolveIssueLink(sampleTypes, 'PDSTDTTA-15446', 'PRDAPD-767', { relation: 'Parent of' });
  assert.equal(parent.direction, 'inward');
  assert.equal(parent.relation, 'Parent of');
  assert.deepEqual(parent.inwardIssue, { key: 'PRDAPD-767' });
  assert.deepEqual(parent.outwardIssue, { key: 'PDSTDTTA-15446' });

  const byTypeAndDir = resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PDSTDTTA-2', {
    linkType: '10000',
    direction: 'outward',
  });
  assert.equal(byTypeAndDir.type.name, 'Blocks');
  assert.equal(byTypeAndDir.relation, 'blocks');
  assert.deepEqual(byTypeAndDir.inwardIssue, { key: 'PDSTDTTA-1' });
  assert.deepEqual(byTypeAndDir.outwardIssue, { key: 'PDSTDTTA-2' });

  const symmetric = resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PRDAPD-821', { relation: 'relates to' });
  assert.equal(symmetric.type.name, 'Relates');
  assert.equal(symmetric.relation, 'relates to');
  const symmetricByType = resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PRDAPD-821', { linkType: 'Relates' });
  assert.equal(symmetricByType.relation, 'relates to');

  assert.throws(
    () => resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PRDAPD-821', { linkType: 'Agile Hive Link' }),
    /区分方向/,
  );
  assert.throws(
    () =>
      resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PRDAPD-821', {
        relation: 'Child of',
        direction: 'inward',
      }),
    /冲突/,
  );
  assert.throws(
    () => resolveIssueLink(sampleTypes, 'PDSTDTTA-1', 'PRDAPD-821', { relation: 'Unknown' }),
    /未找到关联关系/,
  );
  assert.throws(
    () =>
      resolveIssueLink(
        [
          ...sampleTypes,
          { id: '10499', name: 'Duplicate Hive', inward: 'Parent of', outward: 'Child of' },
        ],
        'PDSTDTTA-1',
        'PRDAPD-821',
        { relation: 'Child of' },
      ),
    /匹配多个链接类型/,
  );
});

test('link enforces project scope on source key only, allows cross-project targets, and validates keys', async () => {
  const f = fixture();
  const preview = await f.client.prepareLink('pdstdtta-15446', {
    targetKey: 'prdapd-767',
    relation: 'Child of',
  });
  assert.equal(preview.key, 'PDSTDTTA-15446');
  assert.equal(preview.targetKey, 'PRDAPD-767');
  assert.deepEqual(preview.inwardIssue, { key: 'PDSTDTTA-15446' });
  assert.deepEqual(preview.outwardIssue, { key: 'PRDAPD-767' });
  assert.equal(preview.alreadyLinked, false);

  await assert.rejects(
    () => f.client.prepareLink('OTHER-1', { targetKey: 'PRDAPD-767', relation: 'Child of' }),
    /范围内/,
  );
  await assert.rejects(
    () => f.client.prepareLink('PDSTDTTA-1', { targetKey: 'not-a-key', relation: 'Child of' }),
    /有效 Jira 编号/,
  );
  await assert.rejects(
    () => f.client.prepareLink('PDSTDTTA-1', { targetKey: 'PDSTDTTA-1', relation: 'Child of' }),
    /关联到自身/,
  );
  assert.equal(f.state.writes.length, 0);
});

test('link preview is read-only without receipt, apply writes once, deduplicates existing links, and guards idempotency', () =>
  withHome(async (home) => {
    const readonly = fixture({ writable: false });
    const service = new JiraService();
    service.client = async () => readonly.client;
    try {
      const preview = await service.execute('link', {
        profile: 'test',
        key: 'PDSTDTTA-15446',
        targetKey: 'PRDAPD-767',
        relation: 'Child of',
      });
      assert.equal(preview.apply, false);
      assert.equal(preview.ready, true);
      assert.equal(preview.alreadyLinked, false);
      assert.ok(preview.requestId);
      assert.equal(readonly.state.writes.length, 0);
      await assert.rejects(readFile(path.join(home, 'operations', `${preview.requestId}.json`)), {
        code: 'ENOENT',
      });

      await assert.rejects(
        () =>
          service.execute('link', {
            profile: 'test',
            key: 'PDSTDTTA-15446',
            targetKey: 'PRDAPD-767',
            relation: 'Child of',
            apply: true,
            requestId: preview.requestId,
          }),
        /只读模式/,
      );

      const writable = fixture();
      service.client = async () => writable.client;
      await assert.rejects(
        () =>
          service.execute('link', {
            profile: 'test',
            key: 'PDSTDTTA-15446',
            targetKey: 'PRDAPD-767',
            relation: 'Child of',
            apply: true,
          }),
        /requestId/,
      );

      const writeArgs = {
        profile: 'test',
        key: 'PDSTDTTA-15446',
        targetKey: 'PRDAPD-767',
        relation: 'Child of',
        apply: true,
        requestId: preview.requestId,
      };
      const first = await service.execute('link', writeArgs);
      assert.equal(first.apply, true);
      assert.equal(first.linked, true);
      assert.equal(first.alreadyLinked, false);
      assert.equal(writable.state.writes.length, 1);
      assert.deepEqual(writable.state.writes[0], {
        type: { name: 'Agile Hive Link' },
        inwardIssue: { key: 'PDSTDTTA-15446' },
        outwardIssue: { key: 'PRDAPD-767' },
      });
      assert.deepEqual(first.links, [
        { key: 'PRDAPD-767', summary: 'PRDAPD-767 summary', relation: 'Child of' },
      ]);
      assert.deepEqual(first.issue.links, first.links);

      const readsBeforeReplay = writable.state.reads.length;
      const replay = await service.execute('link', writeArgs);
      assert.deepEqual(replay, first);
      assert.equal(writable.state.writes.length, 1);
      assert.equal(writable.state.reads.length, readsBeforeReplay);

      await assert.rejects(
        () => service.execute('link', { ...writeArgs, targetKey: 'PRDAPD-821' }),
        /其他请求/,
      );

      const existingPreview = await service.execute('link', {
        profile: 'test',
        key: 'PDSTDTTA-15446',
        targetKey: 'PRDAPD-767',
        relation: 'Child of',
      });
      assert.equal(existingPreview.alreadyLinked, true);
      const deduped = await service.execute('link', {
        ...writeArgs,
        requestId: existingPreview.requestId,
      });
      assert.equal(deduped.alreadyLinked, true);
      assert.equal(deduped.linked, false);
      assert.equal(writable.state.writes.length, 1);

      const preFailArgs = { ...writeArgs, relation: 'Bad Relation', requestId: 'pre-fail-req' };
      await assert.rejects(() => service.execute('link', preFailArgs), /未找到关联关系/);
      await assert.rejects(readFile(path.join(home, 'operations', 'pre-fail-req.json')), { code: 'ENOENT' });

      const failing = fixture({ failPost: true });
      service.client = async () => failing.client;
      const failArgs = { ...writeArgs, targetKey: 'PRDAPD-780', requestId: 'uncertain-link' };
      await assert.rejects(() => service.execute('link', failArgs), /503/);
      assert.equal(JSON.parse(await readFile(path.join(home, 'operations', 'uncertain-link.json'), 'utf8')).state, 'unconfirmed');
      await assert.rejects(() => service.execute('link', failArgs), /尚未确认/);
      assert.equal(failing.state.writes.length, 1);
    } finally {
      service.dispose();
    }
  }));

test('CLI supports link-types and link preview/apply with --target/--to/--type/--direction', () =>
  withHome(async (home) => {
    const writes = [];
    const links = [];
    const server = createServer(async (req, res) => {
      if (req.url === '/rest/api/2/issueLinkType' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ issueLinkTypes: sampleTypes }));
        return;
      }
      if (req.url?.startsWith('/rest/api/2/issue/PDSTDTTA-15449') && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '41400',
            key: 'PDSTDTTA-15449',
            fields: {
              project: { key: 'PDSTDTTA' },
              summary: 'CLI link test',
              issuetype: { name: 'Story' },
              status: { id: '10100', name: 'To Do 待办', statusCategory: { key: 'new' } },
              updated: '2026-12-07T10:00:00.000+0800',
              attachment: [],
              issuelinks: links,
            },
          }),
        );
        return;
      }
      if (req.url === '/rest/api/2/issueLink' && req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        writes.push(body);
        links.push({
          id: '9001',
          type: sampleTypes[0],
          outwardIssue: { key: body.outwardIssue.key, fields: { summary: 'P275-襄阳半成品' } },
        });
        res.writeHead(201);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      await jsonWrite(
        path.join(home, 'profiles/work-jira.json'),
        normalizeProfile({
          id: 'work-jira',
          host: `http://127.0.0.1:${port}`,
          projectKeys: ['PDSTDTTA'],
          allowWrites: true,
          credentialStore: 'environment',
        }),
      );
      const env = {
        ...process.env,
        JIRA_FLOW_HOME: home,
        JIRA_FLOW_AUTH_WORK_JIRA: JSON.stringify({ kind: 'bearer', secret: 'fixture-token' }),
      };
      const cli = path.resolve('dist/cli.js');
      const typesOut = JSON.parse((await execFileAsync(process.execPath, [cli, 'link-types'], { env })).stdout);
      assert.equal(typesOut.ok, true);
      assert.equal(typesOut.data.length, 3);

      const previewOut = JSON.parse(
        (
          await execFileAsync(
            process.execPath,
            [cli, 'link', 'PDSTDTTA-15449', '--to', 'PRDAPD-780', '--relation', 'Child of'],
            { env },
          )
        ).stdout,
      );
      assert.equal(previewOut.ok, true);
      assert.equal(previewOut.data.apply, false);
      assert.equal(previewOut.data.alreadyLinked, false);
      assert.equal(writes.length, 0);

      const applyOut = JSON.parse(
        (
          await execFileAsync(
            process.execPath,
            [
              cli,
              'link',
              'PDSTDTTA-15449',
              '--target',
              'PRDAPD-780',
              '--type',
              'Agile Hive Link',
              '--direction',
              'outward',
              '--apply',
              '--request-id',
              previewOut.data.requestId,
            ],
            { env },
          )
        ).stdout,
      );
      assert.equal(applyOut.ok, true);
      assert.equal(applyOut.data.linked, true);
      assert.deepEqual(applyOut.data.links, [
        { key: 'PRDAPD-780', summary: 'P275-襄阳半成品', relation: 'Child of' },
      ]);
      assert.equal(writes.length, 1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }));
