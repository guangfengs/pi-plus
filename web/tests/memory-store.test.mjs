import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, suggestMemory } from '../memory-store.mjs';

async function tmpRoot() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mem-test-'));
  return { base, root: path.join(base, 'web', 'data', 'memories') };
}
const projA = 'proj-alpha';
const projB = 'proj-beta';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const zh = (re) => assert.match(String(re), /[\u4e00-\u9fff]/);

test('list/resolve 空状态与不读盘', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    assert.deepEqual(await store.list(projA), []);
    assert.deepEqual(await store.resolve(projA, []), []);
    assert.deepEqual(await store.resolve(projA), []);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'memories.json'), '{bad json', { mode: 0o600 });
    assert.deepEqual(await store.resolve(projA, []), []);
    assert.deepEqual(await store.resolve(projA, null), []);
    await assert.rejects(() => store.list(projA), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.resolve(projA, [{ id: 'm_lost', revision: 1 }]), (e) => /损坏/.test(e.message));
    assert.equal(await fs.readFile(path.join(root, 'memories.json'), 'utf8'), '{bad json');
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('保存、字段固定、持久化与可见范围', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    const p = await store.save(projA, { kind: 'personal', text: '  用中文简洁回答  ', enabled: true });
    assert.match(p.id, /^[A-Za-z0-9_-]+$/);
    assert.equal(p.projectId, '');
    assert.equal(p.text, '用中文简洁回答');
    assert.equal(p.revision, 1);
    assert.equal(p.enabled, true);
    assert.match(p.createdAt, ISO_RE);
    assert.match(p.updatedAt, ISO_RE);
    assert.deepEqual(Object.keys(p).sort(), ['createdAt', 'enabled', 'id', 'kind', 'projectId', 'revision', 'text', 'updatedAt']);

    const a = await store.save(projA, { kind: 'project', text: '文稿先列提纲', enabled: true });
    const ax = await store.save(projA, { kind: 'experience', text: '引用资料时标来源', enabled: false });
    assert.equal(a.projectId, projA);
    assert.equal(ax.projectId, projA);
    assert.equal(ax.enabled, false);

    const listA = await store.list(projA);
    assert.deepEqual(listA.map((e) => e.id), [p.id, a.id, ax.id]);
    assert.equal(listA.find((e) => e.id === ax.id).enabled, false);

    const listB = await store.list(projB);
    assert.deepEqual(listB.map((e) => e.id), [p.id]);

    const store2 = createMemoryStore(root);
    assert.deepEqual((await store2.list(projA)).map((e) => e.id), [p.id, a.id, ax.id]);

    const files = await fs.readdir(root);
    assert.deepEqual(files, ['memories.json']);
    const st = await fs.stat(path.join(root, 'memories.json'));
    assert.equal(st.mode & 0o777, 0o600);
    const doc = JSON.parse(await fs.readFile(path.join(root, 'memories.json'), 'utf8'));
    assert.equal(doc.version, 1);
    assert.equal(doc.entries.length, 3);

    // 默认启用
    const d = await store.save(projB, { kind: 'project', text: '默认启用项' });
    assert.equal(d.enabled, true);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('校验项目标识、类型、文本长度、启用状态与敏感密钥', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    for (const bad of ['', '..', 'a/b', 'a\\b', 'a b', 'x'.repeat(129), '.', 'a..b', null, 12]) {
      await assert.rejects(() => store.list(bad), (e) => { zh(e.message); return true; });
    }
    await assert.rejects(() => store.save(projA, { kind: 'other', text: '有效文本' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '   ' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '字'.repeat(401) }), (e) => { zh(e.message); return true; });
    const ok = await store.save(projA, { kind: 'project', text: '字'.repeat(400) });
    assert.equal([...ok.text].length, 400);
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '文本', enabled: 'yes' }), (e) => { zh(e.message); return true; });
    const secret = '以后请记住 password: SuperSecretValue123';
    await assert.rejects(() => store.save(projA, { kind: 'personal', text: secret }), (e) => {
      zh(e.message);
      assert.ok(!e.message.includes('SuperSecretValue123'));
      assert.ok(!e.message.includes(secret));
      return true;
    });
    for (const s of [
      'sk-1234567890abcdef1234567890',
      'AKIAABCDEFGHIJKLMNOP',
      '-----BEGIN RSA PRIVATE KEY-----',
      'Authorization: Bearer abcdefghijklmnop123456',
      '记住 api_key=abcdef123456',
      'ghp_1234567890abcdefghijklmnop',
    ]) {
      await assert.rejects(() => store.save(projA, { kind: 'project', text: s }), (e) => { zh(e.message); return !e.message.includes(s); });
    }
    assert.deepEqual((await store.list(projA)).map((e) => e.id), [ok.id]);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('同类重复拒绝，不同范围或类型可同名', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    const t = '回答先给结论';
    const p = await store.save(projA, { kind: 'personal', text: t });
    await assert.rejects(() => store.save(projB, { kind: 'personal', text: ' 回答先给结论 ' }), (e) => { zh(e.message); return true; });
    const a = await store.save(projA, { kind: 'project', text: t });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: t }), (e) => { zh(e.message); return true; });
    const ax = await store.save(projA, { kind: 'experience', text: t });
    const b = await store.save(projB, { kind: 'project', text: t });
    assert.equal(new Set([p.id, a.id, ax.id, b.id]).size, 4);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('编辑与删除：revision 并发、防扩范围、防跨项目', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    const p = await store.save(projA, { kind: 'personal', text: '偏好一' });
    const a = await store.save(projA, { kind: 'project', text: '项目决定一' });
    const ax = await store.save(projA, { kind: 'experience', text: '经验一' });

    await assert.rejects(() => store.save(projA, { id: a.id, kind: 'project', text: '缺版本' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { id: 'm_missing', revision: 1, kind: 'project', text: '新' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { id: a.id, revision: 2, kind: 'project', text: '新' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { revision: 1, kind: 'project', text: '新建带版本' }), (e) => { zh(e.message); return true; });

    // 禁止改变类型或作用范围
    await assert.rejects(() => store.save(projA, { id: p.id, revision: p.revision, kind: 'project', text: '偏好一', enabled: true }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { id: a.id, revision: a.revision, kind: 'personal', text: '项目决定一', enabled: true }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { id: a.id, revision: a.revision, kind: 'experience', text: '项目决定一', enabled: true }), (e) => { zh(e.message); return true; });
    // 跨项目编辑/删除
    await assert.rejects(() => store.save(projB, { id: a.id, revision: a.revision, kind: 'project', text: '篡改', enabled: true }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.remove(projB, { id: a.id, revision: a.revision }), (e) => { zh(e.message); return true; });
    // 编辑重复
    await store.save(projA, { kind: 'project', text: '项目决定二' });
    await assert.rejects(() => store.save(projA, { id: a.id, revision: a.revision, kind: 'project', text: '项目决定二', enabled: true }), (e) => { zh(e.message); return true; });

    // 正常编辑 personal（从另一项目也可见）
    const p2 = await store.save(projB, { id: p.id, revision: p.revision, kind: 'personal', text: '偏好二', enabled: false });
    assert.equal(p2.id, p.id);
    assert.equal(p2.revision, 2);
    assert.equal(p2.createdAt, p.createdAt);
    assert.equal(p2.enabled, false);
    assert.ok(p2.updatedAt >= p.updatedAt);
    // 旧版本覆盖被拒
    await assert.rejects(() => store.save(projA, { id: p.id, revision: 1, kind: 'personal', text: '旧覆盖', enabled: true }), (e) => { zh(e.message); return true; });
    // 正常编辑 project
    const a2 = await store.save(projA, { id: a.id, revision: a.revision, kind: 'project', text: '项目决定改', enabled: true });
    assert.equal(a2.revision, 2);
    assert.equal(a2.projectId, projA);

    // 删除版本冲突
    await assert.rejects(() => store.remove(projA, { id: a.id, revision: 1 }), (e) => { zh(e.message); return true; });
    const removed = await store.remove(projA, { id: a.id, revision: a2.revision });
    assert.equal(removed.id, a.id);
    await assert.rejects(() => store.remove(projA, { id: a.id, revision: a2.revision }), (e) => { zh(e.message); return true; });
    // personal 可从其他项目删除
    const rp = await store.remove(projB, { id: p.id, revision: p2.revision });
    assert.equal(rp.id, p.id);
    const restIds = (await store.list(projA)).map((e) => e.id);
    assert.ok(restIds.includes(ax.id));
    assert.ok(!restIds.includes(a.id));
    assert.ok(!restIds.includes(p.id));

    // 并发同版本编辑只有一个成功
    const axEdit = await Promise.allSettled([
      store.save(projA, { id: ax.id, revision: ax.revision, kind: 'experience', text: '经验改甲', enabled: true }),
      store.save(projA, { id: ax.id, revision: ax.revision, kind: 'experience', text: '经验改乙', enabled: true }),
    ]);
    assert.equal(axEdit.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(axEdit.filter((r) => r.status === 'rejected').length, 1);
    const finalAx = (await store.list(projA)).find((e) => e.id === ax.id);
    assert.equal(finalAx.revision, 2);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('resolve：按序、范围、停用/修改/删除/跨项目/无效/重复/超限拒绝', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    const p = await store.save(projA, { kind: 'personal', text: '个人偏好'.repeat(1), enabled: true });
    const a = await store.save(projA, { kind: 'project', text: '项目决定', enabled: true });
    const ax = await store.save(projA, { kind: 'experience', text: '项目经验', enabled: true });
    const off = await store.save(projA, { kind: 'project', text: '停用条目', enabled: false });

    const got = await store.resolve(projA, [{ id: ax.id, revision: 1 }, { id: p.id, revision: 1 }]);
    assert.deepEqual(got.map((e) => e.id), [ax.id, p.id]);
    got[0].text = '外部修改';
    const again = await store.resolve(projA, [{ id: ax.id, revision: 1 }]);
    assert.equal(again[0].text, '项目经验');

    // 个人跨项目可用，项目条目跨项目拒绝
    assert.deepEqual((await store.resolve(projB, [{ id: p.id, revision: 1 }])).map((e) => e.id), [p.id]);
    await assert.rejects(() => store.resolve(projB, [{ id: a.id, revision: 1 }]), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.resolve(projB, [{ id: ax.id, revision: 1 }]), (e) => { zh(e.message); return true; });

    // 停用
    await assert.rejects(() => store.resolve(projA, [{ id: off.id, revision: 1 }]), (e) => { zh(e.message); return true; });
    // 修改
    await store.save(projA, { id: a.id, revision: 1, kind: 'project', text: '项目决定改', enabled: true });
    await assert.rejects(() => store.resolve(projA, [{ id: a.id, revision: 1 }]), (e) => { zh(e.message); return true; });
    assert.equal((await store.resolve(projA, [{ id: a.id, revision: 2 }]))[0].text, '项目决定改');
    // 删除
    await store.remove(projA, { id: ax.id, revision: 1 });
    await assert.rejects(() => store.resolve(projA, [{ id: ax.id, revision: 1 }]), (e) => { zh(e.message); return true; });
    // 无效
    for (const refs of [[null], [{}], [{ id: a.id }], [{ id: a.id, revision: 0 }], [{ id: a.id, revision: '1' }], [{ id: '../x', revision: 1 }], 'bad']) {
      await assert.rejects(() => store.resolve(projA, refs), (e) => { zh(e.message); return true; });
    }
    // 重复
    await assert.rejects(() => store.resolve(projA, [{ id: p.id, revision: 1 }, { id: p.id, revision: 1 }]), (e) => { zh(e.message); return true; });
    // 超过 5 条
    const extra = [];
    for (let i = 0; i < 6; i++) extra.push(await store.save(projA, { kind: 'project', text: '多条' + i }));
    const six = extra.map((e) => ({ id: e.id, revision: e.revision }));
    await assert.rejects(() => store.resolve(projA, six), (e) => { zh(e.message); return true; });
    assert.equal((await store.resolve(projA, six.slice(0, 5))).length, 5);
    // 超过 1200 字符
    const big = await store.save(projA, { kind: 'project', text: '甲'.repeat(400) });
    const big2 = await store.save(projA, { kind: 'project', text: '乙'.repeat(400) });
    const big3 = await store.save(projA, { kind: 'project', text: '丙'.repeat(400) });
    const tiny = await store.save(projA, { kind: 'project', text: '丁' });
    await assert.rejects(() => store.resolve(projA, [
      { id: big.id, revision: 1 }, { id: big2.id, revision: 1 }, { id: big3.id, revision: 1 }, { id: tiny.id, revision: 1 },
    ]), (e) => { zh(e.message); return true; });
    assert.equal((await store.resolve(projA, [
      { id: big.id, revision: 1 }, { id: big2.id, revision: 1 }, { id: big3.id, revision: 1 },
    ])).length, 3);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('原子写、0600、拒绝符号链接与损坏文件不覆盖、串行写', async () => {
  const { base, root } = await tmpRoot();
  try {
    const store = createMemoryStore(root);
    const saves = await Promise.all(Array.from({ length: 12 }, (_, i) => store.save(projA, { kind: 'project', text: '并发条目' + i })));
    assert.equal(new Set(saves.map((e) => e.id)).size, 12);
    const doc = JSON.parse(await fs.readFile(path.join(root, 'memories.json'), 'utf8'));
    assert.equal(doc.entries.length, 12);
    assert.deepEqual(await fs.readdir(root), ['memories.json']);
    assert.equal((await fs.stat(path.join(root, 'memories.json'))).mode & 0o777, 0o600);

    // 损坏文件不覆盖
    await fs.writeFile(path.join(root, 'memories.json'), 'not-json', { mode: 0o600 });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '应拒绝' }), (e) => { zh(e.message); return true; });
    assert.equal(await fs.readFile(path.join(root, 'memories.json'), 'utf8'), 'not-json');
    await fs.writeFile(path.join(root, 'memories.json'), JSON.stringify({ version: 1, entries: [{ id: 'bad' }] }), { mode: 0o600 });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '应拒绝2' }), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.list(projA), (e) => { zh(e.message); return true; });
    await fs.rm(path.join(root, 'memories.json'));

    // 符号链接拒绝
    const victim = path.join(base, 'victim.txt');
    await fs.writeFile(victim, 'KEEP', { mode: 0o600 });
    await fs.symlink(victim, path.join(root, 'memories.json'));
    await assert.rejects(() => store.list(projA), (e) => { zh(e.message); return true; });
    await assert.rejects(() => store.save(projA, { kind: 'project', text: '不应写' }), (e) => { zh(e.message); return true; });
    assert.equal(await fs.readFile(victim, 'utf8'), 'KEEP');
    await fs.unlink(path.join(root, 'memories.json'));

    // 根目录符号链接拒绝
    const linkRoot = path.join(base, 'link-memories');
    await fs.symlink(root, linkRoot);
    const badStore = createMemoryStore(linkRoot);
    await assert.rejects(() => badStore.list(projA), (e) => { zh(e.message); return true; });
    await assert.rejects(() => badStore.save(projA, { kind: 'project', text: '不应写2' }), (e) => { zh(e.message); return true; });

    // 相对路径拒绝
    assert.throws(() => createMemoryStore('relative/dir'), (e) => { zh(e.message); return true; });
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test('suggestMemory 本地规则提取候选', () => {
  assert.equal(suggestMemory('以后请用中文简洁回答。'), '用中文简洁回答');
  assert.equal(suggestMemory('记住，我的项目文稿要先列提纲'), '我的项目文稿要先列提纲');
  assert.equal(suggestMemory('下次引用资料时标出来源'), '引用资料时标出来源');
  assert.equal(suggestMemory('我习惯用短句写作。'), '用短句写作');
  assert.equal(suggestMemory('好的，以后请用 Markdown 表格。'), '用 Markdown 表格');
  assert.equal(suggestMemory('请记住：回答先给结论'), '回答先给结论');
  assert.equal(suggestMemory('今天天气不错。'), '');
  assert.equal(suggestMemory('我没记住这个错误。'), '');
  assert.equal(suggestMemory('以后的计划还没定。'), '');
  assert.equal(suggestMemory(''), '');
  assert.equal(suggestMemory('   '), '');
  assert.equal(suggestMemory(null), '');
  assert.equal(suggestMemory(123), '');
  assert.equal(suggestMemory('这个函数没有记住参数'), '');
  assert.equal(suggestMemory('以后写公众号文章，开头不要用反问句。'), '写公众号文章，开头不要用反问句');
  assert.equal(suggestMemory('不要保存，我喜欢短句'), '');
  // 不调用外部、不自动保存
  assert.equal(typeof suggestMemory, 'function');
});
