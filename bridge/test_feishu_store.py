#!/usr/bin/env python3
"""bridge/feishu_store.py 单元测试（仅标准库）。

运行：
  python3 -I bridge/test_feishu_store.py -v
"""

import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(SCRIPT_DIR, "feishu_store.py")
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import feishu_store  # noqa: E402


def run_cli(*args, env_extra=None):
    env = os.environ.copy()
    for key in ("FEISHU_BOT_HOME", "FEISHU_TOPICS_FILE", "FEISHU_CHAT_CONTEXT_FILE"):
        env.pop(key, None)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, "-I", SCRIPT, *args],
        capture_output=True,
        text=True,
        env=env,
    )


class TempDirCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = self._tmp.name
        self.topics = os.path.join(self.dir, "feishu", "topics.json")
        self.context = os.path.join(self.dir, "feishu", "chat-context.md")
        os.makedirs(os.path.dirname(self.topics), exist_ok=True)

    def tearDown(self):
        self._tmp.cleanup()

    def write_topics(self, doc):
        with open(self.topics, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
            fh.write("\n")

    def read_topics(self):
        with open(self.topics, "r", encoding="utf-8") as fh:
            return json.load(fh)

    def read_context(self):
        with open(self.context, "r", encoding="utf-8") as fh:
            return fh.read()

    def seed_topics(self):
        self.write_topics(
            {
                "version": 1,
                "sticky_seconds": 123,
                "updated_at": "2026-01-01T00:00:00",
                "custom_top": {"x": 1},
                "topics": [
                    {
                        "slug": "alpha",
                        "name": "旧名",
                        "keywords": ["one"],
                        "summary": "old summary",
                        "chat_id": "chat-1",
                        "feishu_chat_ids": ["oc_1"],
                        "wechat_user_ids": ["wx_1"],
                        "channels": ["weixin"],
                        "created_at": "2026-01-01T00:00:00",
                        "last_active": "2026-01-01T00:00:00",
                        "archived": False,
                        "extra_topic": {"keep": True},
                        "tags": ["keep"],
                    }
                ],
            }
        )


class LockTests(TempDirCase):
    def test_lock_content_mode_and_release(self):
        lock = self.topics + ".lock"
        release = feishu_store.acquire_file_lock(lock)
        try:
            st = os.stat(lock)
            self.assertEqual(stat.S_IMODE(st.st_mode), 0o600)
            with open(lock, "r", encoding="utf-8") as fh:
                raw = fh.read()
            payload = json.loads(raw)
            self.assertEqual(set(payload.keys()), {"pid", "at"})
            self.assertEqual(payload["pid"], os.getpid())
            self.assertIsInstance(payload["at"], int)
            # 与 JSON.stringify({pid, at}) 逐字一致（无空格）
            self.assertEqual(raw, json.dumps(payload, separators=(",", ":")))
        finally:
            release()
        self.assertFalse(os.path.exists(lock))
        release()  # 幂等
        self.assertFalse(os.path.exists(lock))

    def test_lock_mutual_exclusion_and_timeout(self):
        lock = self.topics + ".lock"
        release = feishu_store.acquire_file_lock(lock)
        try:
            started = time.time()
            with self.assertRaises(feishu_store.LockTimeout) as ctx:
                feishu_store.acquire_file_lock(lock, timeout_ms=120)
            elapsed = time.time() - started
            self.assertGreaterEqual(elapsed, 0.09)
            self.assertLess(elapsed, 1.0)
            self.assertIn(lock, str(ctx.exception))
            # 锁仍由先持有者持有，内容未被破坏
            with open(lock, "r", encoding="utf-8") as fh:
                self.assertEqual(json.load(fh)["pid"], os.getpid())
        finally:
            release()
        # 释放后可以立即再拿
        release2 = feishu_store.acquire_file_lock(lock, timeout_ms=200)
        release2()
        self.assertFalse(os.path.exists(lock))

    def test_stale_lock_is_recovered(self):
        lock = self.topics + ".lock"
        with open(lock, "w", encoding="utf-8") as fh:
            fh.write('{"pid":999999,"at":1}')
        old = time.time() - 31
        os.utime(lock, (old, old))
        release = feishu_store.acquire_file_lock(lock, timeout_ms=500, stale_ms=30_000)
        try:
            with open(lock, "r", encoding="utf-8") as fh:
                payload = json.load(fh)
            self.assertEqual(payload["pid"], os.getpid())
            self.assertGreater(payload["at"], 1)
        finally:
            release()
        self.assertFalse(os.path.exists(lock))

    def test_fresh_lock_is_not_stolen(self):
        lock = self.topics + ".lock"
        with open(lock, "w", encoding="utf-8") as fh:
            fh.write('{"pid":999999,"at":1}')
        old = time.time() - 5
        os.utime(lock, (old, old))
        with self.assertRaises(feishu_store.LockTimeout):
            feishu_store.acquire_file_lock(lock, timeout_ms=80, stale_ms=30_000)
        self.assertTrue(os.path.exists(lock))
        os.unlink(lock)

    def test_concurrent_processes_do_not_lose_updates(self):
        count = 6
        procs = []
        for i in range(count):
            procs.append(
                subprocess.Popen(
                    [
                        sys.executable,
                        "-I",
                        SCRIPT,
                        "topics",
                        "upsert",
                        "--slug",
                        "t%d" % i,
                        "--name",
                        "主题%d" % i,
                        "--chat-id",
                        "c%d" % i,
                        "--feishu-chat-id",
                        "oc_%d" % i,
                        "--file",
                        self.topics,
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
            )
        for proc in procs:
            out, err = proc.communicate(timeout=20)
            self.assertEqual(proc.returncode, 0, err)
            self.assertIn("已新建主题", out)
        doc = self.read_topics()
        self.assertEqual(len(doc["topics"]), count)
        self.assertEqual({t["slug"] for t in doc["topics"]}, {"t%d" % i for i in range(count)})
        for topic in doc["topics"]:
            self.assertEqual(topic["feishu_chat_ids"], ["oc_" + topic["slug"][1:]])
        self.assertFalse(os.path.exists(self.topics + ".lock"))
        leftovers = [n for n in os.listdir(os.path.dirname(self.topics)) if ".tmp-" in n]
        self.assertEqual(leftovers, [])


class AtomicWriteTests(TempDirCase):
    def test_atomic_replace_and_mode(self):
        path = os.path.join(self.dir, "x.json")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("old")
        feishu_store.write_file_atomic(path, "new\n", 0o600)
        with open(path, "r", encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "new\n")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual([n for n in os.listdir(self.dir) if ".tmp-" in n], [])

    def test_replace_failure_keeps_original_and_cleans_temp(self):
        path = os.path.join(self.dir, "x.json")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write("original")
        with mock.patch.object(feishu_store.os, "replace", side_effect=OSError("boom")):
            with self.assertRaises(OSError):
                feishu_store.write_file_atomic(path, "changed", 0o600)
        with open(path, "r", encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "original")
        self.assertEqual([n for n in os.listdir(self.dir) if ".tmp-" in n], [])


class TopicsTests(TempDirCase):
    def test_list_output_shape(self):
        self.seed_topics()
        proc = run_cli("topics", "list", "--file", self.topics)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["file"], self.topics)
        self.assertTrue(payload["exists"])
        self.assertIsNone(payload["error"])
        self.assertEqual(payload["updated_at"], "2026-01-01T00:00:00")
        self.assertEqual(payload["sticky_seconds"], 123)
        self.assertEqual(len(payload["topics"]), 1)
        topic = payload["topics"][0]
        self.assertEqual(
            list(topic.keys()),
            ["slug", "name", "chat_id", "last_active", "archived", "channels"],
        )
        self.assertEqual(topic["slug"], "alpha")
        self.assertEqual(topic["channels"], ["weixin", "feishu"])

    def test_list_missing_file(self):
        proc = run_cli("topics", "list", "--file", self.topics)
        self.assertEqual(proc.returncode, 0)
        payload = json.loads(proc.stdout)
        self.assertFalse(payload["exists"])
        self.assertEqual(payload["topics"], [])

    def test_touch_updates_last_active_and_keeps_extra_fields(self):
        self.seed_topics()
        before = self.read_topics()["topics"][0]
        proc = run_cli("topics", "touch", "--slug", "alpha", "--file", self.topics)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("已更新主题 alpha（旧名）", proc.stdout)
        doc = self.read_topics()
        self.assertEqual(doc["custom_top"], {"x": 1})
        self.assertEqual(doc["sticky_seconds"], 123)
        self.assertEqual(doc["updated_at"], doc["topics"][0]["last_active"])
        topic = doc["topics"][0]
        self.assertEqual(topic["created_at"], before["created_at"])
        self.assertEqual(topic["extra_topic"], {"keep": True})
        self.assertEqual(topic["tags"], ["keep"])
        self.assertEqual(topic["feishu_chat_ids"], ["oc_1"])
        self.assertEqual(topic["wechat_user_ids"], ["wx_1"])
        self.assertEqual(topic["channels"], ["weixin", "feishu"])
        self.assertRegex(topic["last_active"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")
        self.assertNotEqual(topic["last_active"], before["last_active"])
        self.assertEqual([n for n in os.listdir(os.path.dirname(self.topics)) if ".lock" in n], [])

    def test_touch_missing_slug_exits_1_without_writing(self):
        self.seed_topics()
        with open(self.topics, "rb") as fh:
            before = fh.read()
        proc = run_cli("topics", "touch", "--slug", "nope", "--file", self.topics)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("不存在", proc.stderr)
        with open(self.topics, "rb") as fh:
            self.assertEqual(fh.read(), before)

    def test_upsert_creates_topic_with_fields(self):
        proc = run_cli(
            "topics",
            "upsert",
            "--slug",
            "beta",
            "--name",
            "新主题",
            "--chat-id",
            "chat-b",
            "--feishu-chat-id",
            "oc_a",
            "--feishu-chat-id",
            "oc_b",
            "--summary",
            "一句话摘要",
            "--keywords",
            "甲，乙, 丙",
            "--file",
            self.topics,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("已新建主题 beta（新主题）chat_id=chat-b", proc.stdout)
        doc = self.read_topics()
        self.assertEqual(doc["version"], 1)
        self.assertEqual(doc["sticky_seconds"], feishu_store.DEFAULT_STICKY_SECONDS)
        self.assertEqual(len(doc["topics"]), 1)
        topic = doc["topics"][0]
        self.assertEqual(topic["slug"], "beta")
        self.assertEqual(topic["name"], "新主题")
        self.assertEqual(topic["summary"], "一句话摘要")
        self.assertEqual(topic["keywords"], ["甲", "乙", "丙"])
        self.assertEqual(topic["chat_id"], "chat-b")
        self.assertEqual(topic["feishu_chat_ids"], ["oc_a", "oc_b"])
        self.assertEqual(topic["archived"], False)
        self.assertEqual(topic["channels"], ["feishu"])
        self.assertEqual(topic["created_at"], topic["last_active"])
        self.assertEqual(stat.S_IMODE(os.stat(self.topics).st_mode), 0o600)

    def test_upsert_requires_slug(self):
        proc = run_cli("topics", "upsert", "--name", "no slug", "--file", self.topics)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("--slug", proc.stderr)

    def test_upsert_merges_and_preserves_extra_fields(self):
        self.seed_topics()
        proc = run_cli(
            "topics",
            "upsert",
            "--slug",
            "alpha",
            "--name",
            "新名",
            "--summary",
            "new summary",
            "--keywords",
            "k1,k2,k3",
            "--archived",
            "true",
            "--feishu-chat-id",
            "oc_2",
            "--channel",
            "feishu",
            "--file",
            self.topics,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("已合并主题 alpha（新名）", proc.stdout)
        doc = self.read_topics()
        self.assertEqual(doc["custom_top"], {"x": 1})
        self.assertEqual(doc["sticky_seconds"], 123)
        self.assertEqual(len(doc["topics"]), 1)
        topic = doc["topics"][0]
        self.assertEqual(topic["name"], "新名")
        self.assertEqual(topic["summary"], "new summary")
        self.assertEqual(topic["keywords"], ["k1", "k2", "k3"])
        self.assertEqual(topic["archived"], True)
        self.assertEqual(topic["chat_id"], "chat-1")
        self.assertEqual(topic["feishu_chat_ids"], ["oc_1", "oc_2"])
        self.assertEqual(topic["wechat_user_ids"], ["wx_1"])
        self.assertEqual(topic["extra_topic"], {"keep": True})
        self.assertEqual(topic["tags"], ["keep"])
        self.assertEqual(topic["created_at"], "2026-01-01T00:00:00")
        self.assertEqual(topic["channels"], ["weixin", "feishu"])

        # --archived false 重开主题
        proc = run_cli(
            "topics", "upsert", "--slug", "alpha", "--archived", "false", "--file", self.topics
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.read_topics()["topics"][0]["archived"], False)

    def test_upsert_keeps_existing_chat_id_when_omitted(self):
        self.seed_topics()
        run_cli("topics", "upsert", "--slug", "alpha", "--summary", "s2", "--file", self.topics)
        topic = self.read_topics()["topics"][0]
        self.assertEqual(topic["chat_id"], "chat-1")
        self.assertEqual(topic["feishu_chat_ids"], ["oc_1"])

    def test_upsert_weixin_channel_and_user(self):
        run_cli(
            "topics",
            "upsert",
            "--slug",
            "wx",
            "--channel",
            "weixin",
            "--user",
            "u_1",
            "--file",
            self.topics,
        )
        doc = self.read_topics()
        topic = doc["topics"][0]
        self.assertEqual(topic["channels"], ["weixin"])
        self.assertEqual(topic["wechat_user_ids"], ["u_1"])


class ContextTests(TempDirCase):
    HEADER = "<!-- 每行一轮「用户：问题 ／ 我：回答要点」，最多 20 行，最新的在最后；由「飞书消息处理」自动化维护。 -->"

    def seed_context(self, count):
        lines = [self.HEADER]
        for i in range(count):
            lines.append("- 2026-01-01 00:%02d [主题] 用户：q%d ／ 我：a%d" % (i % 60, i, i))
        with open(self.context, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        return lines

    def test_append_keeps_last_20_lines_and_header(self):
        old = self.seed_context(24)
        proc = run_cli(
            "context",
            "append",
            "--topic",
            "新话题",
            "--question",
            "问题",
            "--answer",
            "回答",
            "--file",
            self.context,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("已追加上下文并保留最后 20 行", proc.stdout)
        content = self.read_context()
        lines = content.split("\n")
        self.assertEqual(lines[0], self.HEADER)
        body = [l for l in lines[1:] if l.strip()]
        self.assertEqual(len(body), 20)
        # 24 + 1 = 25 行，保留最后 20 行 → 旧的第 6..24 行 + 新行（丢掉 q0..q4）
        self.assertEqual(body[0], old[1 + 5])
        self.assertEqual(body[-2], old[-1])
        self.assertIn("[新话题] 用户：问题 ／ 我：回答", body[-1])
        self.assertRegex(
            body[-1],
            r"^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} \[新话题\] 用户：问题 ／ 我：回答$",
        )
        self.assertTrue(content.endswith("\n"))
        self.assertEqual(stat.S_IMODE(os.stat(self.context).st_mode), 0o600)

    def test_append_format_truncation_and_whitespace(self):
        proc = run_cli(
            "context",
            "append",
            "--topic",
            "T" * 30,
            "--question",
            "问" * 60 + "\n换行",
            "--answer",
            "答" * 100,
            "--file",
            self.context,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        line = self.read_context().strip()
        match = re.match(r"^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) \[(.+?)\] 用户：(.+?) ／ 我：(.+)$", line)
        self.assertIsNotNone(match, line)
        self.assertEqual(match.group(2), "T" * 24 + "…")
        self.assertEqual(match.group(3), "问" * 50 + "…")
        self.assertEqual(match.group(4), "答" * 80 + "…")

    def test_append_from_files(self):
        q_file = os.path.join(self.dir, "q.txt")
        a_file = os.path.join(self.dir, "a.txt")
        with open(q_file, "w", encoding="utf-8") as fh:
            fh.write("问题来自文件\n")
        with open(a_file, "w", encoding="utf-8") as fh:
            fh.write("回答来自文件")
        proc = run_cli(
            "context",
            "append",
            "--topic",
            "文件",
            "--question-file",
            q_file,
            "--answer-file",
            a_file,
            "--file",
            self.context,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        line = self.read_context().strip()
        self.assertIn("[文件] 用户：问题来自文件 ／ 我：回答来自文件", line)

    def test_append_requires_question_and_answer(self):
        proc = run_cli("context", "append", "--topic", "x", "--file", self.context)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("需要 --question", proc.stderr)
        self.assertFalse(os.path.exists(self.context))

    def test_append_max_lines(self):
        self.seed_context(5)
        proc = run_cli(
            "context",
            "append",
            "--topic",
            "t",
            "--question",
            "q",
            "--answer",
            "a",
            "--max-lines",
            "3",
            "--file",
            self.context,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [l for l in self.read_context().split("\n") if l.strip()]
        self.assertEqual(lines[0], self.HEADER)
        self.assertEqual(len(lines), 4)  # header + 3
        self.assertIn("q ／ 我：a", lines[-1])

    def test_concurrent_context_appends(self):
        lines = [self.HEADER]
        with open(self.context, "w", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
        procs = []
        for i in range(6):
            procs.append(
                subprocess.Popen(
                    [
                        sys.executable,
                        "-I",
                        SCRIPT,
                        "context",
                        "append",
                        "--topic",
                        "并发",
                        "--question",
                        "q%d" % i,
                        "--answer",
                        "a%d" % i,
                        "--file",
                        self.context,
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
            )
        for proc in procs:
            out, err = proc.communicate(timeout=20)
            self.assertEqual(proc.returncode, 0, err)
        lines = [l for l in self.read_context().split("\n") if l.strip()]
        self.assertEqual(lines[0], self.HEADER)
        self.assertEqual(len(lines), 7)
        for i in range(6):
            self.assertTrue(any("q%d ／ 我：a%d" % (i, i) in l for l in lines[1:]))
        self.assertFalse(os.path.exists(self.context + ".lock"))


class PathTests(unittest.TestCase):
    def clean_env(self, **values):
        env = {
            "FEISHU_BOT_HOME": "",
            "FEISHU_TOPICS_FILE": "",
            "FEISHU_CHAT_CONTEXT_FILE": "",
        }
        env.update(values)
        return mock.patch.dict(os.environ, env)

    def test_default_paths(self):
        with self.clean_env():
            home = os.path.expanduser("~")
            expected_topics = os.path.join(home, ".orca", "bots", "github", "feishu", "topics.json")
            expected_context = os.path.join(home, ".orca", "bots", "github", "feishu", "chat-context.md")
            self.assertEqual(feishu_store.resolve_topics_file({}), expected_topics)
            self.assertEqual(feishu_store.resolve_context_file({}), expected_context)

    def test_bot_home_env(self):
        with self.clean_env(FEISHU_BOT_HOME="/tmp/bot-home"):
            self.assertEqual(
                feishu_store.resolve_topics_file({}), "/tmp/bot-home/feishu/topics.json"
            )
            self.assertEqual(
                feishu_store.resolve_context_file({}), "/tmp/bot-home/feishu/chat-context.md"
            )

    def test_explicit_file_env_overrides_bot_home(self):
        with self.clean_env(
            FEISHU_BOT_HOME="/tmp/bot-home",
            FEISHU_TOPICS_FILE="/tmp/custom/topics.json",
            FEISHU_CHAT_CONTEXT_FILE="/tmp/custom/ctx.md",
        ):
            self.assertEqual(
                feishu_store.resolve_topics_file({}), "/tmp/custom/topics.json"
            )
            self.assertEqual(feishu_store.resolve_context_file({}), "/tmp/custom/ctx.md")

    def test_cli_file_and_bot_home_flags_override_env(self):
        with self.clean_env(
            FEISHU_BOT_HOME="/tmp/bot-home",
            FEISHU_TOPICS_FILE="/tmp/custom/topics.json",
        ):
            self.assertEqual(
                feishu_store.resolve_topics_file({"file": ["/tmp/flag/topics.json"]}),
                "/tmp/flag/topics.json",
            )
            self.assertEqual(
                feishu_store.resolve_topics_file({"bot-home": "/tmp/flag-home"}),
                "/tmp/flag-home/feishu/topics.json",
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
