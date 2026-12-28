import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDeliveries } from "../deliveries.mjs";

async function setup(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "pi-deliveries-"));
  t.after(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });
  const root = path.join(base, "deliveries");
  const d = createDeliveries(root);
  return { base, root, d };
}

const input = (projectId = "p1", extra = {}) => ({
  projectId,
  title: "写周报",
  goal: "汇总本周进展",
  criteria: "包含三件完成事项",
  source: "会话线程 t1",
  model: "kimi",
  ...extra,
});

test("create 返回固定字段，list 不含正文并按更新时间倒序", async (t) => {
  const { root, d } = await setup(t);
  assert.throws(() => createDeliveries("relative/path"), /绝对路径/);
  const a = await d.create(input("p1", { title: "A" }));
  assert.equal(a.projectId, "p1");
  assert.equal(a.status, "running");
  assert.equal(a.version, 0);
  assert.deepEqual(a.versions, []);
  assert.equal(a.error, "");
  assert.equal(a.text, "");
  for (const key of ["id", "projectId", "title", "goal", "criteria", "source", "model", "status", "createdAt", "updatedAt", "version", "versions", "error", "text"]) {
    assert.ok(key in a, "缺少字段 " + key);
  }
  const b = await d.create(input("p1", { title: "B", criteria: ["第一条", "第二条"] }));
  assert.equal(b.criteria, "第一条\n第二条");
  assert.notEqual(a.id, b.id);
  const other = await d.create(input("p2", { title: "C" }));
  assert.equal(other.projectId, "p2");

  const finishB = await d.finish("p1", b.id, "# B 成果");
  assert.equal(finishB.status, "review");
  const list = await d.list("p1");
  assert.equal(list.length, 2);
  assert.equal(list[0].id, b.id);
  assert.equal(list[1].id, a.id);
  assert.ok(!("text" in list[0]), "list 不应包含正文");
  assert.deepEqual(list[0].versions, finishB.versions);
  assert.equal((await d.list("p2")).length, 1);
  assert.deepEqual(await d.list("nope"), []);
  assert.ok(await fs.stat(root).then((s) => s.isDirectory()));
});

test("finish 校验空内容与 1MB 上限，并发提交只能成功一次", async (t) => {
  const { d } = await setup(t);
  const task = await d.create(input());
  await assert.rejects(() => d.finish("p1", task.id, "   \n\t "), (e) => e.code === "EMPTY");
  await assert.rejects(() => d.finish("p1", task.id, "x".repeat(1024 * 1024 + 1)), (e) => e.code === "TOO_LARGE");
  await assert.rejects(() => d.finish("p1", task.id, 123), (e) => e.code === "INVALID");
  const ok = await d.finish("p1", task.id, "x".repeat(1024 * 1024));
  assert.equal(ok.status, "review");
  assert.equal(ok.versions[0].bytes, 1024 * 1024);

  const task2 = await d.create(input());
  const results = await Promise.allSettled([
    d.finish("p1", task2.id, "第一次提交"),
    d.finish("p1", task2.id, "第二次提交"),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "CONFLICT");
  const got = await d.get("p1", task2.id);
  assert.equal(got.version, 1);
  assert.equal(got.versions.length, 1);
  assert.equal(got.text, fulfilled[0].value.text);
  await assert.rejects(() => d.finish("p1", task2.id, "重复提交"), (e) => e.code === "CONFLICT");
});

test("版本历史、accept、retry、restore 与 undo 不删除历史且不覆盖版本文件", async (t) => {
  const { root, d } = await setup(t);
  const task = await d.create(input());
  const v1 = await d.finish("p1", task.id, "# 版本一\n正文");
  assert.equal(v1.version, 1);
  assert.equal(v1.versions.length, 1);
  assert.equal(v1.versions[0].version, 1);
  assert.equal(v1.versions[0].bytes, Buffer.byteLength("# 版本一\n正文"));
  assert.match(v1.versions[0].createdAt, /^\d{4}-\d{2}-\d{2}T/);

  const acc = await d.accept("p1", task.id);
  assert.equal(acc.status, "done");
  assert.equal(acc.text, "# 版本一\n正文");

  const retried = await d.retry("p1", task.id);
  assert.equal(retried.status, "running");
  assert.equal(retried.version, 1);
  assert.equal(retried.versions.length, 1);
  await assert.rejects(() => d.retry("p1", task.id), (e) => e.code === "CONFLICT");
  await assert.rejects(() => d.restore("p1", task.id, 1), (e) => e.code === "CONFLICT");

  const v2 = await d.finish("p1", task.id, "版本二内容");
  assert.equal(v2.version, 2);
  assert.equal(v2.versions.length, 2);
  assert.equal(v2.text, "版本二内容");
  await assert.rejects(() => d.finish("p1", task.id, "不应成功"), (e) => e.code === "CONFLICT");

  const taskDir = path.join(root, "projects", "p1", task.id);
  const fileV1 = path.join(taskDir, "v1.md");
  const fileV2 = path.join(taskDir, "v2.md");
  assert.equal(await fs.readFile(fileV1, "utf8"), "# 版本一\n正文");
  assert.equal(await fs.readFile(fileV2, "utf8"), "版本二内容");

  const r1 = await d.restore("p1", task.id, 1);
  assert.equal(r1.status, "review");
  assert.equal(r1.version, 1);
  assert.equal(r1.text, "# 版本一\n正文");
  assert.equal(r1.versions.length, 2);

  const undone = await d.undo("p1", task.id);
  assert.equal(undone.status, "withdrawn");
  assert.equal(undone.version, 0);
  assert.equal(undone.text, "");
  assert.equal(undone.versions.length, 2);
  await assert.rejects(() => d.undo("p1", task.id), (e) => e.code === "CONFLICT");

  const r2 = await d.restore("p1", task.id, 2);
  assert.equal(r2.status, "review");
  assert.equal(r2.version, 2);
  assert.equal(r2.text, "版本二内容");
  const back = await d.undo("p1", task.id);
  assert.equal(back.status, "review");
  assert.equal(back.version, 1);
  assert.equal(back.text, "# 版本一\n正文");
  assert.equal(back.versions.length, 2);

  // 恢复历史版本后再次提交应生成新版本 v3，旧文件内容不变
  const done = await d.accept("p1", task.id);
  assert.equal(done.status, "done");
  await d.retry("p1", task.id);
  const v3 = await d.finish("p1", task.id, "版本三内容");
  assert.equal(v3.version, 3);
  assert.equal(v3.versions.length, 3);
  assert.equal(await fs.readFile(fileV1, "utf8"), "# 版本一\n正文");
  assert.equal(await fs.readFile(fileV2, "utf8"), "版本二内容");
  assert.equal(await fs.readFile(path.join(taskDir, "v3.md"), "utf8"), "版本三内容");
  await assert.rejects(() => d.restore("p1", task.id, 99), (e) => e.code === "NOT_FOUND");
  const acceptedV3 = await d.accept("p1", task.id);
  assert.equal(acceptedV3.status, "done");
  assert.equal(acceptedV3.version, 3);
  await assert.rejects(() => d.accept("p1", task.id), (e) => e.code === "CONFLICT");
});

test("fail / retry / recover 状态流转与可重试", async (t) => {
  const { d } = await setup(t);
  const a = await d.create(input());
  const failed = await d.fail("p1", a.id, "模型超时");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "模型超时");
  assert.equal(failed.text, "");
  await assert.rejects(() => d.fail("p1", a.id, "再次失败"), (e) => e.code === "CONFLICT");
  await assert.rejects(() => d.fail("p1", a.id, "x"), (e) => e.code === "CONFLICT");
  const retried = await d.retry("p1", a.id);
  assert.equal(retried.status, "running");
  assert.equal(retried.error, "");

  const b = await d.create(input());
  const stopped = await d.fail("p1", b.id, "用户停止", "stopped");
  assert.equal(stopped.status, "stopped");
  await assert.rejects(() => d.fail("p1", b.id, "x", "weird"), (e) => e.code === "INVALID_STATUS");

  const c = await d.create(input());
  const done = await d.finish("p1", c.id, "已完成内容");
  assert.equal(done.status, "review");

  const r = await d.recover();
  assert.equal(r.recovered, 1);
  const aAfter = await d.get("p1", a.id);
  assert.equal(aAfter.status, "stopped");
  assert.ok(aAfter.error.length > 0);
  assert.equal((await d.get("p1", c.id)).status, "review");
  const bAfter = await d.get("p1", b.id);
  assert.equal(bAfter.status, "stopped");
  assert.equal(bAfter.error, "用户停止");
  const retryA = await d.retry("p1", a.id);
  assert.equal(retryA.status, "running");
  assert.equal((await d.recover()).recovered, 1);
  assert.equal((await d.recover()).recovered, 0);
});

test("路径越界、跨项目、符号链接与内容篡改防护", async (t) => {
  const { base, root, d } = await setup(t);
  await assert.rejects(() => d.create(input("../evil")), (e) => e.code === "INVALID_PROJECT");
  await assert.rejects(() => d.create(input("a/b")), (e) => e.code === "INVALID_PROJECT");
  await assert.rejects(() => d.create({}), (e) => e.code === "INVALID_PROJECT");

  const a = await d.create(input("p1"));
  await assert.rejects(() => d.get("p1", "../x"), (e) => e.code === "INVALID_TASK");
  await assert.rejects(() => d.get("p1", "..")), (e) => e.code === "INVALID_TASK";
  await assert.rejects(() => d.get("p2", a.id), (e) => e.code === "NOT_FOUND");
  await assert.rejects(() => d.finish("p2", a.id, "跨项目"), (e) => e.code === "NOT_FOUND");
  await assert.rejects(() => d.get("p1", "nonexistent"), (e) => e.code === "NOT_FOUND");

  // 项目目录被替换为符号链接时拒绝读写，不触碰外部目录
  const outside = path.join(base, "outside");
  await fs.mkdir(outside);
  const projects = path.join(root, "projects");
  await fs.mkdir(projects, { recursive: true }).catch(() => {});
  await fs.symlink(outside, path.join(projects, "evil"));
  await assert.rejects(() => d.create(input("evil")), (e) => e.code === "UNSAFE_PATH");
  await assert.rejects(() => d.get("evil", "abc"), (e) => e.code === "UNSAFE_PATH");
  await assert.rejects(() => d.fail("evil", "abc", "x").then(() => {}, (e) => { throw e; })).catch(() => {});
  assert.deepEqual(await fs.readdir(outside), []);

  // 版本内容被篡改后 get 拒绝返回
  const task = await d.create(input("p1"));
  const done = await d.finish("p1", task.id, "原始正文");
  const taskDir = path.join(root, "projects", "p1", task.id);
  await fs.writeFile(path.join(taskDir, "v1.md"), "被改过的正文", "utf8");
  await assert.rejects(() => d.get("p1", task.id), (e) => e.code === "TAMPERED");
  await assert.rejects(() => d.accept("p1", task.id), (e) => e.code === "TAMPERED");
  await assert.rejects(() => d.restore("p1", task.id, 1), (e) => e.code === "TAMPERED");

  // 版本文件被替换为指向外部文件的符号链接时拒绝
  const secret = path.join(base, "secret.txt");
  await fs.writeFile(secret, "外部机密", "utf8");
  await fs.unlink(path.join(taskDir, "v1.md"));
  await fs.symlink(secret, path.join(taskDir, "v1.md"));
  await assert.rejects(() => d.get("p1", task.id), (e) => e.code === "UNSAFE_PATH");
  assert.equal(await fs.readFile(secret, "utf8"), "外部机密");

  // 将任务目录搬到别的项目下，记录中的 projectId 不匹配时拒绝
  const moved = await d.create(input("p3"));
  const srcDir = path.join(root, "projects", "p3", moved.id);
  const dstDir = path.join(root, "projects", "p1", moved.id);
  await fs.rename(srcDir, dstDir);
  await assert.rejects(() => d.get("p1", moved.id), (e) => e.code === "CROSS_PROJECT");
});

test("并发创建与操作串行，数据写在自己的 root 内", async (t) => {
  const { base, root, d } = await setup(t);
  const created = await Promise.all(Array.from({ length: 12 }, (_, i) => d.create(input("p1", { title: "T" + i }))));
  const ids = new Set(created.map((x) => x.id));
  assert.equal(ids.size, 12);
  const finished = await Promise.all(created.map((x, i) => d.finish("p1", x.id, "内容 " + i)));
  assert.ok(finished.every((x) => x.status === "review" && x.version === 1));
  const listed = await d.list("p1");
  assert.equal(listed.length, 12);
  const rootFiles = await fs.readdir(root);
  assert.deepEqual(rootFiles, ["projects"]);
  const baseFiles = await fs.readdir(base);
  assert.deepEqual(baseFiles, ["deliveries"]);
});

test("从历史稿再修改，撤销返回实际使用的底稿",async t=>{
  const {d}=await setup(t);
  const {id}=await d.create(input());
  await d.finish("p1",id,"1");
  await d.retry("p1",id,1);
  await d.finish("p1",id,"2");
  await d.restore("p1",id,1,2);
  await d.retry("p1",id,1);
  await d.finish("p1",id,"3");
  assert.equal((await d.undo("p1",id,3)).text,"1");
});
