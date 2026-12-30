#!/usr/bin/env python3
"""Unit tests for feishu_personal.py and orca_qa.py (stdlib unittest, no network)."""
import importlib.util
import json
import os
import shutil
import stat
import tempfile
import textwrap
import time
import unittest
from unittest import mock

SCRIPT_DIR = os.path.dirname(os.path.realpath(__file__))
import sys
sys.path.insert(0, SCRIPT_DIR)

import feishu_personal as fp  # noqa: E402


FAKE_LARK = textwrap.dedent(
    """#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
md = ""
if "--markdown" in args:
    ref = args[args.index("--markdown") + 1]
    if ref.startswith("@"):
        try:
            with open(ref[1:], encoding="utf-8") as mf:
                md = mf.read()
        except Exception:
            md = ""
with open(os.environ["LARK_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps({"args": args, "markdown": md}, ensure_ascii=False) + "\\n")
cmd = args[1] if len(args) > 1 else ""
def respond(name):
    path = os.environ.get("LARK_" + name + "_RESPONSE")
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            sys.stdout.write(f.read())
        return True
    return False
if cmd == "+messages-send":
    if not respond("SEND"):
        print(json.dumps({"ok": True, "data": {"message_id": "om_sent_" + (args[args.index("--chat-id")+1] if "--chat-id" in args else "x")}}))
elif cmd == "+messages-reply":
    if not respond("REPLY"):
        print(json.dumps({"ok": True, "data": {"message_id": "om_reply_1"}}))
elif cmd == "+chat-list":
    if not respond("CHATLIST"):
        print(json.dumps({"ok": True, "data": {"chats": []}}))
elif cmd == "+chat-messages-list":
    cid = args[args.index("--chat-id") + 1] if "--chat-id" in args else ""
    path = os.environ.get("LARK_MESSAGES_RESPONSE_" + cid) or os.environ.get("LARK_MESSAGES_RESPONSE")
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            sys.stdout.write(f.read())
    else:
        print(json.dumps({"ok": True, "data": {"messages": []}}))
else:
    print(json.dumps({"ok": True}))
"""
)


class BaseCase(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="feishu-personal-test-")
        self.home = os.path.join(self.root, "bot")
        os.makedirs(os.path.join(self.home, "logs"), exist_ok=True)
        os.makedirs(os.path.join(self.home, "qa"), exist_ok=True)
        self.bin_dir = os.path.join(self.root, "bin")
        os.makedirs(self.bin_dir, exist_ok=True)
        self.lark_log = os.path.join(self.root, "lark.log")
        self.lark_path = os.path.join(self.bin_dir, "lark-cli")
        with open(self.lark_path, "w", encoding="utf-8") as f:
            f.write(FAKE_LARK)
        os.chmod(self.lark_path, 0o755)
        self.env_backup = os.environ.copy()
        os.environ["PATH"] = self.bin_dir + os.pathsep + os.environ.get("PATH", "")
        os.environ["LARK_LOG"] = self.lark_log

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.env_backup)
        shutil.rmtree(self.root, ignore_errors=True)

    def make_config(self, env=None, doc=None):
        env = env or {}
        doc = doc or {}
        return fp.build_config(self.home, env, doc, "ou_owner", "oc_owner_chat")

    def lark_calls(self):
        if not os.path.exists(self.lark_log):
            return []
        with open(self.lark_log, encoding="utf-8") as f:
            return [json.loads(line) for line in f if line.strip()]

    def write_response(self, kind, payload):
        path = os.path.join(self.root, f"{kind}.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.environ["LARK_" + kind + "_RESPONSE"] = path
        return path


class ConfigTests(BaseCase):
    def test_defaults_are_generic_and_off(self):
        cfg = self.make_config()
        self.assertFalse(cfg["personal_watch"]["enabled"])
        self.assertEqual(cfg["personal_watch"]["poll_seconds"], 60)
        self.assertTrue(cfg["personal_watch"]["watch_p2p"])
        self.assertTrue(cfg["personal_watch"]["watch_groups"])
        self.assertFalse(cfg["auto_send"]["enabled"])
        self.assertFalse(cfg["auto_send"]["dry_run"])
        self.assertEqual(cfg["auto_send"]["min_confidence"], "high")
        self.assertEqual(cfg["orca_qa_command"], "")
        self.assertEqual(cfg["orca_qa_script"], "")
        self.assertEqual(cfg["auto_send"]["allowed_chats"], [])
        self.assertEqual(cfg["reaction_emojis"][0], "OK")
        self.assertTrue(cfg["draft_store"].endswith(os.path.join("qa", "drafts.json")))
        self.assertEqual(cfg["owner_open_id"], "ou_owner")

    def test_env_overrides_bridge_config(self):
        doc = {
            "personalWatch": {"enabled": True, "pollSeconds": 30, "maxChats": 5, "skipPeerIds": ["ou_agent"]},
            "autoSend": {"enabled": True, "dryRun": True, "allowedChats": ["oc_a"]},
            "reactionEmojis": ["OK", "DONE"],
            "draftStore": "~/custom/drafts.json",
        }
        cfg = self.make_config(env={"FEISHU_POLL_SECONDS": "15", "FEISHU_AUTO_SEND_DRY_RUN": "0"}, doc=doc)
        self.assertTrue(cfg["personal_watch"]["enabled"])
        self.assertEqual(cfg["personal_watch"]["poll_seconds"], 15)
        self.assertEqual(cfg["personal_watch"]["max_chats"], 5)
        self.assertEqual(cfg["personal_watch"]["skip_peer_ids"], ["ou_agent"])
        self.assertTrue(cfg["auto_send"]["enabled"])
        self.assertFalse(cfg["auto_send"]["dry_run"])
        self.assertEqual(cfg["auto_send"]["allowed_chats"], ["oc_a"])
        self.assertEqual(cfg["reaction_emojis"], ["OK", "DONE"])
        self.assertTrue(cfg["draft_store"].endswith("custom/drafts.json"))


    def test_qa_prompt_config_and_env_propagation(self):
        doc = {"qa": {
            "instruction": "配置模板 {question}",
            "promptFile": "/tmp/cfg-prompt.md",
            "domain": "配置领域",
            "example": "配置示例",
            "docsRoot": "~/docs",
        }}
        cfg = self.make_config(doc=doc)
        self.assertEqual(cfg["qa"]["instruction"], "配置模板 {question}")
        self.assertEqual(cfg["qa"]["prompt_file"], "/tmp/cfg-prompt.md")
        self.assertEqual(cfg["qa"]["domain"], "配置领域")
        self.assertEqual(cfg["qa"]["example"], "配置示例")
        self.assertEqual(cfg["qa"]["docs_root"], "~/docs")

        env = {
            "FEISHU_QA_INSTRUCTION": "环境模板 {question}",
            "FEISHU_QA_PROMPT_FILE": "/tmp/env-prompt.md",
            "FEISHU_QA_DOMAIN": "环境领域",
            "FEISHU_QA_EXAMPLE": "环境示例",
        }
        cfg2 = self.make_config(env=env, doc=doc)
        self.assertEqual(cfg2["qa"]["instruction"], "环境模板 {question}")
        self.assertEqual(cfg2["qa"]["prompt_file"], "/tmp/env-prompt.md")
        self.assertEqual(cfg2["qa"]["domain"], "环境领域")
        self.assertEqual(cfg2["qa"]["example"], "环境示例")

        # run_qa forwards the QA prompt options to the built-in/custom script via env.
        script = os.path.join(self.bin_dir, "fake-qa-env.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write(textwrap.dedent("""#!/usr/bin/env python3
import json, os
keys = ["FEISHU_BOT_HOME", "FEISHU_QA_INSTRUCTION", "FEISHU_QA_PROMPT_FILE",
        "FEISHU_QA_DOMAIN", "FEISHU_QA_EXAMPLE", "FEISHU_QA_DOCS_ROOT"]
print(json.dumps({
    "ok": True,
    "answer": json.dumps({k: os.environ.get(k) for k in keys}, ensure_ascii=False),
    "confidence": "high", "confidence_reason": "env", "evidence": ["x"],
    "uncertain": False, "sensitive": False, "relevant": True,
}, ensure_ascii=False))
"""))
        os.chmod(script, 0o755)
        cfg3 = self.make_config(env={"FEISHU_QA_SCRIPT": script, **env}, doc=doc)
        result = fp.run_qa(cfg3, {"chat_type": "p2p", "chat_id": "oc_x", "chat_name": "x",
                                  "sender": "x", "content": "q"})
        self.assertTrue(result["ok"], result)
        seen = json.loads(result["answer"])
        self.assertEqual(seen["FEISHU_BOT_HOME"], self.home)
        self.assertEqual(seen["FEISHU_QA_INSTRUCTION"], "环境模板 {question}")
        self.assertEqual(seen["FEISHU_QA_PROMPT_FILE"], "/tmp/env-prompt.md")
        self.assertEqual(seen["FEISHU_QA_DOMAIN"], "环境领域")
        self.assertEqual(seen["FEISHU_QA_EXAMPLE"], "环境示例")
        self.assertEqual(seen["FEISHU_QA_DOCS_ROOT"], "~/docs")

    def test_built_in_qa_script_env_is_used_and_no_external_default(self):
        script = os.path.join(SCRIPT_DIR, "orca_qa.py")
        cfg = self.make_config(env={"FEISHU_QA_SCRIPT": script})
        self.assertEqual(cfg["orca_qa_script"], script)
        self.assertEqual(cfg["orca_qa_command"], "")
        argv, error = fp.resolve_qa_argv(cfg)
        self.assertEqual(error, "")
        self.assertEqual(argv[1], script)
        self.assertIn("python", os.path.basename(argv[0]).lower())
        # No built-in script and no explicit command -> clear error (never falls back to ~/.local/bin).
        empty = self.make_config()
        argv2, error2 = fp.resolve_qa_argv(empty)
        self.assertEqual(argv2, [])
        self.assertIn("FEISHU_QA_SCRIPT", error2)


class CommandParsingTests(unittest.TestCase):
    def test_parse_bot_command(self):
        self.assertEqual(fp.parse_bot_command("回复"), ("send_latest", None))
        self.assertEqual(fp.parse_bot_command(" 好的。"), ("send_latest", None))
        self.assertEqual(fp.parse_bot_command("OK"), ("send_latest", None))
        self.assertEqual(fp.parse_bot_command("确认"), ("send_latest", None))
        self.assertEqual(fp.parse_bot_command("发 a1b2"), ("send", "a1b2"))
        self.assertEqual(fp.parse_bot_command("发送 #a1b2"), ("send", "a1b2"))
        self.assertEqual(fp.parse_bot_command("回 a1b2"), ("send", "a1b2"))
        self.assertEqual(fp.parse_bot_command("取消 a1b2"), ("cancel", "a1b2"))
        self.assertEqual(fp.parse_bot_command("看 a1b2"), ("show", "a1b2"))
        self.assertEqual(fp.parse_bot_command("草稿"), ("list", None))
        self.assertEqual(fp.parse_bot_command("待发"), ("list", None))
        self.assertEqual(fp.parse_bot_command("白名单"), ("whitelist", None))
        self.assertEqual(fp.parse_bot_command("开启自动发送"), ("auto_on", None))
        self.assertEqual(fp.parse_bot_command("关闭自动发送"), ("auto_off", None))
        self.assertEqual(fp.parse_bot_command("信任 a1b2"), ("trust", "a1b2"))
        self.assertEqual(fp.parse_bot_command("信任 #a1b2"), ("trust", "a1b2"))
        self.assertEqual(fp.parse_bot_command("不信任 a1b2"), ("distrust", "a1b2"))
        self.assertEqual(fp.parse_bot_command("不信任 群名称"), ("distrust", "群名称"))
        self.assertEqual(fp.parse_bot_command("不信任 oc_abc123"), ("distrust", "oc_abc123"))
        self.assertIsNone(fp.parse_bot_command("请帮我看看这个"))
        self.assertEqual(fp.parse_bot_command("发吧"), ("send_latest", None))

    def test_coarse_filter(self):
        kw = fp.DEFAULT_SYSTEM_KEYWORDS
        self.assertTrue(fp.is_system_question_candidate("teleops 的抽检包和人工质检有什么区别？", kw + ["teleops"]))
        self.assertTrue(fp.is_system_question_candidate("这个接口数据为什么不对", kw))
        self.assertFalse(fp.is_system_question_candidate("今天中午吃什么", kw))
        self.assertFalse(fp.is_system_question_candidate("哈哈", kw))
        self.assertFalse(fp.is_system_question_candidate("数据", kw))


class AutoSendEvaluationTests(BaseCase):
    def _draft(self, **overrides):
        draft = {
            "id": "a1b2",
            "chat_id": "oc_allowed",
            "question": "抽检包和人工质检有什么区别？",
            "answer": "人工质检逐条领取；抽检按包批量复核。",
            "confidence": "high",
            "confidence_reason": "有明确文档",
            "evidence": ["docs/overview.md"],
            "uncertain": False,
            "sensitive": False,
        }
        draft.update(overrides)
        return draft

    def _cfg(self, env=None, doc=None):
        base_env = {"FEISHU_AUTO_SEND_ENABLED": "1", "FEISHU_AUTO_SEND_ALLOWED_CHATS": "oc_allowed"}
        if env:
            base_env.update(env)
        return self.make_config(env=base_env, doc=doc)

    def test_high_confidence_with_evidence_passes(self):
        cfg = self._cfg()
        draft = self._draft()
        decision = fp.evaluate_auto_send(cfg, draft, [draft])
        self.assertTrue(decision["eligible"])
        self.assertTrue(decision["would_auto_send"])
        self.assertTrue(decision["auto_send"])

    def test_dry_run_never_auto_sends(self):
        cfg = self._cfg(env={"FEISHU_AUTO_SEND_DRY_RUN": "1"})
        draft = self._draft()
        decision = fp.evaluate_auto_send(cfg, draft, [draft])
        self.assertTrue(decision["would_auto_send"])
        self.assertFalse(decision["auto_send"])
        self.assertTrue(decision["dry_run"])

    def test_rejections(self):
        cases = [
            (self._draft(confidence="medium"), "confidence"),
            (self._draft(uncertain=True), "uncertain=true"),
            (self._draft(sensitive=True), "sensitive=true"),
            (self._draft(evidence=[]), "evidence empty"),
            (self._draft(answer="不太确定，建议确认一下"), "uncertain wording"),
            (self._draft(chat_id="oc_other"), "chat not in allowedChats"),
            (self._draft(question="生产变更影响面"), "deny keyword"),
        ]
        for draft, expected in cases:
            cfg = self._cfg(doc={"autoSend": {"enabled": True, "allowedChats": ["oc_allowed"], "denyKeywords": ["生产变更"]}})
            decision = fp.evaluate_auto_send(cfg, draft, [draft])
            self.assertFalse(decision["auto_send"], expected)
            self.assertTrue(any(expected in reason for reason in decision["reasons"]), decision["reasons"])

    def test_external_chat_never_autosends(self):
        cfg = self._cfg()
        draft = self._draft(external=True)
        decision = fp.evaluate_auto_send(cfg, draft, [draft])
        self.assertFalse(decision["eligible"])
        self.assertFalse(decision["would_auto_send"])
        self.assertFalse(decision["auto_send"])
        self.assertIn("external_chat", decision["reasons"])

    def test_empty_allowed_chats_blocks(self):
        cfg = self.make_config(env={"FEISHU_AUTO_SEND_ENABLED": "1"})
        draft = self._draft()
        decision = fp.evaluate_auto_send(cfg, draft, [draft])
        self.assertFalse(decision["auto_send"])
        self.assertIn("allowedChats empty", decision["reasons"])

    def test_duplicate_and_rate_limit(self):
        cfg = self._cfg()
        draft = self._draft()
        sent = self._draft(id="old1")
        sent.update({"status": "sent", "auto_sent": True, "sent_at": fp.now_iso()})
        decision = fp.evaluate_auto_send(cfg, draft, [draft, sent])
        self.assertFalse(decision["auto_send"])
        self.assertTrue(any("duplicate" in r for r in decision["reasons"]))

        cfg = self._cfg(env={"FEISHU_AUTO_SEND_MAX_PER_HOUR": "1"})
        sent2 = self._draft(id="old2", question="另一个问题？", answer="另一个答案。")
        sent2.update({"status": "sent", "auto_sent": True, "sent_at": fp.now_iso()})
        decision = fp.evaluate_auto_send(cfg, draft, [draft, sent2])
        self.assertFalse(decision["auto_send"])
        self.assertTrue(any("maxPerHour" in r for r in decision["reasons"]))

    def test_normalize_qa_plain_text_falls_back_to_low(self):
        result = fp.normalize_qa_result(None, fallback_answer="纯文本答案")
        self.assertEqual(result["confidence"], "low")
        self.assertTrue(result["uncertain"])
        self.assertEqual(result["evidence"], [])
        structured = fp.normalize_qa_result({
            "ok": True, "answer": "答", "confidence": "HIGH", "confidence_reason": "r",
            "evidence": ["a.md"], "uncertain": "false", "sensitive": "true", "relevant": "false",
        })
        self.assertEqual(structured["confidence"], "high")
        self.assertFalse(structured["uncertain"])
        self.assertTrue(structured["sensitive"])
        self.assertFalse(structured["relevant"])


class DraftAndReactionTests(BaseCase):
    def _seed_pending(self, cfg, notify="om_notify_1"):
        store = fp.DraftStore(cfg["draft_store"])
        with store.locked() as doc:
            doc["drafts"].append({
                "id": "a1b2", "chat_type": "p2p", "chat_id": "oc_dm", "chat_name": "同事",
                "sender": "同事", "sender_id": "ou_peer", "message_id": "om_src_1",
                "question": "抽检是什么？", "answer": "抽检是按包批量复核。",
                "source": "私聊", "status": "pending", "created_at": fp.now_iso(),
                "confidence": "high", "confidence_reason": "ok", "evidence": ["doc.md"],
                "uncertain": False, "sensitive": False, "auto_sent": False,
                "notify_message_id": notify,
            })
            store.save(doc)
        return store

    def test_reaction_sends_once_and_checks_owner_emoji_and_message(self):
        cfg = self.make_config()
        store = self._seed_pending(cfg)
        audit = fp.AuditLog(cfg["audit_log"])

        evt_other = {"event": {"message_id": "om_notify_1", "reaction_type": {"emoji_type": "THUMBSUP"},
                               "user_id": {"open_id": "ou_other"}}}
        self.assertEqual(fp.handle_reaction_event(cfg, store, audit, evt_other)["action"], "ignored")

        evt_emoji = {"event": {"message_id": "om_notify_1", "reaction_type": {"emoji_type": "SMILE"},
                               "user_id": {"open_id": "ou_owner"}}}
        self.assertEqual(fp.handle_reaction_event(cfg, store, audit, evt_emoji)["action"], "ignored")

        evt_ok = {"event": {"message_id": "om_notify_1", "reaction_type": {"emoji_type": "THUMBSUP"},
                            "user_id": {"open_id": "ou_owner"}, "operator_type": "user"}}
        result = fp.handle_reaction_event(cfg, store, audit, evt_ok)
        self.assertEqual(result["action"], "sent")
        draft = store.snapshot()["drafts"][0]
        self.assertEqual(draft["status"], "sent")
        self.assertEqual(draft["send_mode"], "reaction")
        calls = self.lark_calls()
        replies = [c["args"] for c in calls if c["args"][1] == "+messages-reply"]
        self.assertEqual(len(replies), 1)
        self.assertIn("--as", replies[0])
        self.assertIn("user", replies[0])
        self.assertIn("dm-draft-a1b2", replies[0])
        sends = [c for c in calls if c["args"][1] == "+messages-send"]
        self.assertEqual(len(sends), 1)
        self.assertIn("oc_owner_chat", sends[0]["args"])

        # A duplicate reaction event must not send/receipt again.
        again = fp.handle_reaction_event(cfg, store, audit, evt_ok)
        self.assertEqual(again["action"], "ignored")
        self.assertEqual(len([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"]), 1)
        self.assertEqual(len([c for c in self.lark_calls() if c["args"][1] == "+messages-send"]), 1)
        with open(cfg["audit_log"], encoding="utf-8") as f:
            events = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(events[-1]["event"], "sent")
        self.assertIn("confidence", events[-1])
        self.assertIn("evidence", events[-1])

    def _seed_external(self, cfg, notify="om_notify_ext", legacy=False):
        store = fp.DraftStore(cfg["draft_store"])
        draft = {
            "id": "e1e1", "chat_type": "group", "chat_id": "oc_ext_group", "chat_name": "小智的课题",
            "sender": "吴多智/吴小智", "sender_id": "ou_96a40f816ad3807bfa10e17f260134d7",
            "message_id": "om_src_ext", "question": "@吴多智 teleops系统架构",
            "answer": "teleops 系统架构说明……", "source": "群：小智的课题", "status": "pending",
            "created_at": fp.now_iso(), "confidence": "high", "evidence": ["docs/overview.md"],
            "uncertain": False, "sensitive": False, "auto_sent": False,
            "notify_message_id": notify,
        }
        if not legacy:
            draft["external"] = True
        with store.locked() as doc:
            doc["drafts"].append(draft)
            store.save(doc)
        return store

    def test_external_reaction_does_not_call_user_send_and_replies_manual_copy(self):
        cfg = self.make_config()
        store = self._seed_external(cfg)
        audit = fp.AuditLog(cfg["audit_log"])
        evt = {"event": {"message_id": "om_notify_ext", "reaction_type": {"emoji_type": "THUMBSUP"},
                         "user_id": {"open_id": "ou_owner"}, "operator_type": "user"}}
        result = fp.handle_reaction_event(cfg, store, audit, evt)
        self.assertEqual(result["action"], "blocked")
        self.assertEqual(result["reason"], "external_chat")
        draft = store.snapshot()["drafts"][0]
        self.assertEqual(draft["status"], "manual")
        self.assertEqual(draft["blocked_reason"], "external_chat")
        self.assertFalse(draft.get("auto_sent"))
        calls = self.lark_calls()
        self.assertEqual([c for c in calls if c["args"][1] == "+messages-reply"], [])
        sends = [c for c in calls if c["args"][1] == "+messages-send"]
        self.assertEqual(len(sends), 1)
        receipt = self._last_markdown(sends[-1])
        self.assertIn("这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复", receipt)
        self.assertIn("teleops 系统架构说明", receipt)
        with open(cfg["audit_log"], encoding="utf-8") as f:
            events = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(events[-1]["event"], "external_blocked")
        self.assertTrue(events[-1]["external"])

        # Clicking again (draft is now manual) still yields the manual-copy receipt, never user send.
        again = fp.handle_reaction_event(cfg, store, audit, evt)
        self.assertEqual(again["action"], "blocked")
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])

    def test_external_send_commands_reply_manual_copy_not_user_send(self):
        cfg = self.make_config()
        store = self._seed_external(cfg)
        audit = fp.AuditLog(cfg["audit_log"])
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "发 e1e1", "oc_owner_chat", "om_x1"))
        reply = self._last_markdown(self.lark_calls()[-1])
        self.assertIn("这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复", reply)
        self.assertIn("teleops 系统架构说明", reply)
        self.assertEqual(store.snapshot()["drafts"][0]["status"], "manual")
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])

        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "回复", "oc_owner_chat", "om_x2"))
        reply = self._last_markdown(self.lark_calls()[-1])
        self.assertIn("请手动复制草稿回复", reply)
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])

        # External draft cannot be trusted into autoSend whitelist.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 e1e1", "oc_owner_chat", "om_x3"))
        self.assertIn("不能加入自动发送白名单", self._last_markdown(self.lark_calls()[-1]))
        self.assertEqual(cfg["auto_send"]["allowed_chats"], [])

    def test_legacy_external_draft_looks_up_chat_list_and_blocks(self):
        cfg = self.make_config()
        store = self._seed_external(cfg, notify="om_notify_legacy", legacy=True)
        audit = fp.AuditLog(cfg["audit_log"])
        self.write_response("CHATLIST", {
            "ok": True,
            "data": {"chats": [{"chat_id": "oc_ext_group", "chat_mode": "group", "name": "小智的课题", "external": True}]},
        })
        evt = {"event": {"message_id": "om_notify_legacy", "reaction_type": {"emoji_type": "OK"},
                         "user_id": {"open_id": "ou_owner"}, "operator_type": "user"}}
        result = fp.handle_reaction_event(cfg, store, audit, evt)
        self.assertEqual(result["action"], "blocked")
        draft = store.snapshot()["drafts"][0]
        self.assertTrue(draft["external"])
        self.assertEqual(draft["status"], "manual")
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])

    def test_non_external_reaction_still_sends(self):
        cfg = self.make_config()
        store = self._seed_pending(cfg)
        audit = fp.AuditLog(cfg["audit_log"])
        evt = {"event": {"message_id": "om_notify_1", "reaction_type": {"emoji_type": "THUMBSUP"},
                         "user_id": {"open_id": "ou_owner"}, "operator_type": "user"}}
        result = fp.handle_reaction_event(cfg, store, audit, evt)
        self.assertEqual(result["action"], "sent")
        self.assertEqual(len([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"]), 1)

    def test_bot_commands_list_show_cancel_and_send(self):
        cfg = self.make_config()
        store = self._seed_pending(cfg)
        audit = fp.AuditLog(cfg["audit_log"])

        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "草稿", "oc_owner_chat", "om_c1"))
        sends = [c for c in self.lark_calls() if c["args"][1] == "+messages-send"]
        self.assertEqual(len(sends), 1)
        self.assertIn("待发草稿 1 条", self._last_markdown(sends[-1]))

        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "看 a1b2", "oc_owner_chat", "om_c2"))
        sends = [c for c in self.lark_calls() if c["args"][1] == "+messages-send"]
        self.assertIn("抽检是按包批量复核", self._last_markdown(sends[-1]))

        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "取消 a1b2", "oc_owner_chat", "om_c3"))
        self.assertEqual(store.snapshot()["drafts"][0]["status"], "cancelled")

        # Cancelled drafts cannot be sent.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "发 a1b2", "oc_owner_chat", "om_c4"))
        self.assertEqual(store.snapshot()["drafts"][0]["status"], "cancelled")
        self.assertEqual(len([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"]), 0)

        # A fresh pending draft: "回复" sends latest and mentions remaining.
        with store.locked() as doc:
            doc["drafts"].append({
                "id": "b2c3", "chat_type": "p2p", "chat_id": "oc_dm2", "chat_name": "同事2",
                "sender": "同事2", "sender_id": "ou_peer2", "message_id": "om_src_2",
                "question": "问题2？", "answer": "答案2", "status": "pending",
                "created_at": fp.now_iso(), "confidence": "low", "evidence": [],
            })
            store.save(doc)
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "回复", "oc_owner_chat", "om_c5"))
        self.assertEqual(store.snapshot()["drafts"][-1]["status"], "sent")
        self.assertEqual(len([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"]), 1)

    def _seed_whitelist_drafts(self, cfg):
        store = fp.DraftStore(cfg["draft_store"])
        with store.locked() as doc:
            doc["drafts"].extend([
                {
                    "id": "g1g1", "chat_type": "group", "chat_id": "oc_group_1", "chat_name": "系统交流群",
                    "sender": "成员甲", "sender_id": "ou_m1", "message_id": "om_g1",
                    "question": "群问题？", "answer": "群答案", "status": "pending",
                    "created_at": fp.now_iso(), "confidence": "high", "evidence": ["doc.md"],
                },
                {
                    "id": "p2p2", "chat_type": "p2p", "chat_id": "oc_dm_1", "chat_name": "同事乙",
                    "sender": "同事乙", "sender_id": "ou_p1", "message_id": "om_p1",
                    "question": "私聊问题？", "answer": "私聊答案", "status": "pending",
                    "created_at": fp.now_iso(), "confidence": "high", "evidence": ["doc.md"],
                },
            ])
            store.save(doc)
        return store

    def _write_bridge_config(self, auto_send):
        path = os.path.join(self.home, "feishu", "bridge-config.json")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"ownerOpenId": "ou_owner", "ownerChatId": "oc_owner_chat", "autoSend": auto_send}, f)
        return path

    def _read_bridge_config(self):
        path = os.path.join(self.home, "feishu", "bridge-config.json")
        with open(path, encoding="utf-8") as f:
            return json.load(f)

    def test_whitelist_trust_distrust_and_toggle_commands(self):
        cfg_doc = {
            "autoSend": {
                "enabled": True, "dryRun": True, "minConfidence": "high",
                "allowedChats": [], "maxPerHour": 5,
            }
        }
        self._write_bridge_config(cfg_doc["autoSend"])
        cfg = self.make_config(doc=cfg_doc)
        store = self._seed_whitelist_drafts(cfg)
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])

        # Whitelist empty + can't enable.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "白名单", "oc_owner_chat", "om_w1", state=state))
        self.assertIn("白名单：空", self._last_markdown(self.lark_calls()[-1]))
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "开启自动发送", "oc_owner_chat", "om_w2", state=state))
        self.assertIn("白名单为空", self._last_markdown(self.lark_calls()[-1]))
        self.assertTrue(cfg["auto_send"]["dry_run"])

        # Trust a group draft: adds chat_id, persists config, updates state and receipt.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 g1g1", "oc_owner_chat", "om_w3", state=state))
        reply = self._last_markdown(self.lark_calls()[-1])
        self.assertIn("已信任 系统交流群", reply)
        self.assertIn("dryRun=true", reply)
        self.assertIn("开启自动发送", reply)
        self.assertEqual(cfg["auto_send"]["allowed_chats"], ["oc_group_1"])
        saved = self._read_bridge_config()
        self.assertEqual(saved["autoSend"]["allowedChats"], ["oc_group_1"])
        self.assertEqual(saved["autoSend"]["dryRun"], True)
        state_doc = state.data
        self.assertEqual(state_doc["autoSend"]["allowedChats"], ["oc_group_1"])

        # Trust a p2p draft: label 私聊：某人.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 p2p2", "oc_owner_chat", "om_w4", state=state))
        reply = self._last_markdown(self.lark_calls()[-1])
        self.assertIn("已信任 私聊：同事乙", reply)
        self.assertEqual(cfg["auto_send"]["allowed_chats"], ["oc_group_1", "oc_dm_1"])
        self.assertEqual(self._read_bridge_config()["autoSend"]["allowedChats"], ["oc_group_1", "oc_dm_1"])

        # Whitelist lists names, ids and policy.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "白名单", "oc_owner_chat", "om_w5", state=state))
        listing = self._last_markdown(self.lark_calls()[-1])
        self.assertIn("enabled=true", listing)
        self.assertIn("dryRun=true", listing)
        self.assertIn("minConfidence=high", listing)
        self.assertIn("系统交流群（oc_group_1）", listing)
        self.assertIn("私聊：同事乙（oc_dm_1）", listing)

        # Enable actual auto-send: dryRun=false, persisted.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "开启自动发送", "oc_owner_chat", "om_w6", state=state))
        self.assertTrue(cfg["auto_send"]["enabled"])
        self.assertFalse(cfg["auto_send"]["dry_run"])
        saved = self._read_bridge_config()["autoSend"]
        self.assertEqual(saved["enabled"], True)
        self.assertEqual(saved["dryRun"], False)
        self.assertEqual(state.data["autoSend"]["dryRun"], False)

        # Trust receipt now reports dryRun=false.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 g1g1", "oc_owner_chat", "om_w7", state=state))
        self.assertIn("dryRun=false", self._last_markdown(self.lark_calls()[-1]))

        # Disable auto-send: enabled=false, dryRun=true.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "关闭自动发送", "oc_owner_chat", "om_w8", state=state))
        self.assertFalse(cfg["auto_send"]["enabled"])
        self.assertTrue(cfg["auto_send"]["dry_run"])
        saved = self._read_bridge_config()["autoSend"]
        self.assertEqual(saved["enabled"], False)
        self.assertEqual(saved["dryRun"], True)
        self.assertIn("已关闭自动发送", self._last_markdown(self.lark_calls()[-1]))

        # Distrust by group name, by chat_id, and by draft id.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "不信任 系统交流群", "oc_owner_chat", "om_w9", state=state))
        self.assertEqual(cfg["auto_send"]["allowed_chats"], ["oc_dm_1"])
        self.assertEqual(self._read_bridge_config()["autoSend"]["allowedChats"], ["oc_dm_1"])
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "不信任 oc_dm_1", "oc_owner_chat", "om_w10", state=state))
        self.assertEqual(cfg["auto_send"]["allowed_chats"], [])
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "不信任 系统交流群", "oc_owner_chat", "om_w11", state=state))
        self.assertIn("白名单里没有", self._last_markdown(self.lark_calls()[-1]))

        # Trust then distrust by draft id.
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 p2p2", "oc_owner_chat", "om_w12", state=state))
        self.assertEqual(cfg["auto_send"]["allowed_chats"], ["oc_dm_1"])
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "不信任 p2p2", "oc_owner_chat", "om_w13", state=state))
        self.assertEqual(cfg["auto_send"]["allowed_chats"], [])

        with open(cfg["audit_log"], encoding="utf-8") as f:
            events = [json.loads(line) for line in f if line.strip()]
        names = [e.get("event") for e in events]
        self.assertIn("auto_send_trust", names)
        self.assertIn("auto_send_distrust", names)
        self.assertIn("auto_send_on", names)
        self.assertIn("auto_send_off", names)

    def test_trust_unknown_draft_and_notification_footer(self):
        cfg = self.make_config()
        store = self._seed_pending(cfg)
        audit = fp.AuditLog(cfg["audit_log"])
        self.assertTrue(fp.handle_bot_command(cfg, store, audit, "信任 9999", "oc_owner_chat", "om_u1"))
        self.assertIn("没有草稿 #9999", self._last_markdown(self.lark_calls()[-1]))

        draft = store.snapshot()["drafts"][0]
        text = fp.format_draft_notification(draft)
        self.assertIn("回复「信任 a1b2」以后这个会话可自动发高置信答案。", text)

    def _last_markdown(self, call):
        return call.get("markdown", "") if isinstance(call, dict) else ""


class WatchProcessingTests(BaseCase):
    def _qa_script(self, payload):
        script = os.path.join(self.bin_dir, "fake-qa.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nimport json, sys\n")
            f.write(f"print(json.dumps({payload!r}, ensure_ascii=False))\n")
        os.chmod(script, 0o755)
        return script

    def _msg(self):
        return {
            "chat_type": "p2p", "chat_id": "oc_allowed", "chat_name": "同事",
            "sender": "同事", "sender_id": "ou_peer", "create_time": "2026-12-30 10:00",
            "message_id": "om_new_1", "content": "抽检包和人工质检有什么区别？",
        }

    def test_dry_run_creates_pending_draft_and_notifies_without_sending(self):
        payload = {
            "ok": True, "answer": "人工质检逐条领取；抽检按包批量复核。", "confidence": "high",
            "confidence_reason": "有明确文档依据", "evidence": ["docs/overview.md"],
            "uncertain": False, "sensitive": False, "relevant": True,
        }
        qa = self._qa_script(payload)
        cfg = self.make_config(env={
            "FEISHU_ORCA_QA_COMMAND": qa,
            "FEISHU_AUTO_SEND_ENABLED": "1",
            "FEISHU_AUTO_SEND_DRY_RUN": "1",
            "FEISHU_AUTO_SEND_ALLOWED_CHATS": "oc_allowed",
        })
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        outcome = fp.process_new_message(cfg, store, state, audit, self._msg())
        self.assertEqual(outcome["action"], "notified")
        drafts = store.snapshot()["drafts"]
        self.assertEqual(len(drafts), 1)
        self.assertTrue(drafts[0]["would_auto_send"])
        self.assertEqual(drafts[0]["status"], "pending")
        self.assertEqual(drafts[0]["notify_message_id"], "om_sent_oc_owner_chat")
        calls = self.lark_calls()
        self.assertEqual([c for c in calls if c["args"][1] == "+messages-reply"], [])
        self.assertEqual(len([c for c in calls if c["args"][1] == "+messages-send"]), 1)
        self.assertIn("dryRun", self._last_markdown([c for c in calls if c["args"][1] == "+messages-send"][-1]))
        with open(cfg["audit_log"], encoding="utf-8") as f:
            entries = [json.loads(line) for line in f if line.strip()]
        self.assertTrue(entries[0]["would_auto_send"])
        self.assertFalse(entries[0]["auto_sent"])
        self.assertEqual(entries[0]["confidence"], "high")
        self.assertEqual(entries[0]["evidence"], ["docs/overview.md"])

    def test_eligible_autosend_sends_replies_receipts_and_audits(self):
        payload = {
            "ok": True, "answer": "人工质检逐条领取；抽检按包批量复核。", "confidence": "high",
            "confidence_reason": "有明确文档依据", "evidence": ["docs/overview.md"],
            "uncertain": False, "sensitive": False, "relevant": True,
        }
        qa = self._qa_script(payload)
        cfg = self.make_config(env={
            "FEISHU_ORCA_QA_COMMAND": qa,
            "FEISHU_AUTO_SEND_ENABLED": "1",
            "FEISHU_AUTO_SEND_ALLOWED_CHATS": "oc_allowed",
        })
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        outcome = fp.process_new_message(cfg, store, state, audit, self._msg())
        self.assertEqual(outcome["action"], "auto_sent")
        draft = store.snapshot()["drafts"][0]
        self.assertEqual(draft["status"], "sent")
        self.assertTrue(draft["auto_sent"])
        calls = self.lark_calls()
        self.assertEqual(len([c for c in calls if c["args"][1] == "+messages-reply"]), 1)
        sends = [c for c in calls if c["args"][1] == "+messages-send"]
        self.assertEqual(len(sends), 1)
        self.assertIn("autoSend", self._last_markdown(sends[-1]))
        with open(cfg["audit_log"], encoding="utf-8") as f:
            entries = [json.loads(line) for line in f if line.strip()]
        sent_events = [e for e in entries if e["event"] == "auto_sent"]
        self.assertEqual(len(sent_events), 1)
        self.assertTrue(sent_events[0]["auto_sent"])
        self.assertEqual(sent_events[0]["confidence"], "high")
        self.assertEqual(sent_events[0]["evidence"], ["docs/overview.md"])

    def test_sensitive_answer_never_autosends(self):
        payload = {
            "ok": True, "answer": "需要改生产配置，建议人工确认。", "confidence": "high",
            "confidence_reason": "有依据", "evidence": ["docs/overview.md"],
            "uncertain": False, "sensitive": True, "relevant": True,
        }
        qa = self._qa_script(payload)
        cfg = self.make_config(env={
            "FEISHU_ORCA_QA_COMMAND": qa,
            "FEISHU_AUTO_SEND_ENABLED": "1",
            "FEISHU_AUTO_SEND_DRY_RUN": "1",
            "FEISHU_AUTO_SEND_ALLOWED_CHATS": "oc_allowed",
        })
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        outcome = fp.process_new_message(cfg, store, state, audit, self._msg())
        self.assertEqual(outcome["action"], "notified")
        draft = store.snapshot()["drafts"][0]
        self.assertFalse(draft["would_auto_send"])
        self.assertTrue(any("sensitive" in r for r in draft["decision_reasons"]))
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])

    def test_non_system_message_skips_qa(self):
        qa = self._qa_script({"ok": True, "answer": "x", "relevant": False, "confidence": "low"})
        cfg = self.make_config(env={"FEISHU_ORCA_QA_COMMAND": qa})
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        msg = self._msg()
        msg["content"] = "今天中午吃什么"
        outcome = fp.process_new_message(cfg, store, state, audit, msg)
        self.assertEqual(outcome["action"], "skipped")
        self.assertEqual(outcome["reason"], "coarse_filter")
        self.assertEqual(store.snapshot()["drafts"], [])

    def _group_msg(self, content="teleops系统架构"):
        return {
            "chat_type": "group", "chat_id": "oc_group", "chat_name": "系统群",
            "sender": "吴多智/吴小智", "sender_id": "ou_96a40f816ad3807bfa10e17f260134d7",
            "create_time": "2026-12-30 10:00", "message_id": "om_group_1",
            "content": content,
        }

    def test_group_short_question_goes_to_qa_and_draft_flow(self):
        payload = {
            "ok": True, "answer": "teleops 系统架构包含 Teleops 服务端、采集端与工作流引擎等模块。",
            "confidence": "medium", "confidence_reason": "可检索到系统总览文档",
            "evidence": ["teleops_server/docs/teleops-system-overview.md"],
            "uncertain": False, "sensitive": False, "relevant": True,
        }
        qa = self._qa_script(payload)
        cfg = self.make_config(env={"FEISHU_ORCA_QA_COMMAND": qa})
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        outcome = fp.process_new_message(cfg, store, state, audit, self._group_msg())
        self.assertEqual(outcome["action"], "notified")
        drafts = store.snapshot()["drafts"]
        self.assertEqual(len(drafts), 1)
        self.assertEqual(drafts[0]["question"], "teleops系统架构")
        self.assertEqual(drafts[0]["chat_type"], "group")
        self.assertEqual(drafts[0]["sender_id"], "ou_96a40f816ad3807bfa10e17f260134d7")
        self.assertEqual(drafts[0]["confidence"], "medium")
        self.assertFalse(state.data.get("lastSkip"))

    def test_group_qa_not_relevant_is_recorded_with_would_draft(self):
        qa = self._qa_script({
            "ok": True, "answer": "看起来不是系统问题", "confidence": "low",
            "confidence_reason": "没有系统相关依据", "evidence": [],
            "uncertain": True, "sensitive": False, "relevant": False,
        })
        cfg = self.make_config(env={"FEISHU_ORCA_QA_COMMAND": qa})
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        logs = []
        outcome = fp.process_new_message(cfg, store, state, audit, self._group_msg(), log=logs.append)
        self.assertEqual(outcome["action"], "skipped")
        self.assertEqual(outcome["reason"], "qa_not_relevant")
        self.assertTrue(outcome["would_draft"])
        self.assertEqual(store.snapshot()["drafts"], [])
        watch = state.data["personalWatch"]
        self.assertEqual(watch["skipped"], 1)
        self.assertEqual(watch["wouldDrafts"], 1)
        self.assertEqual(watch["lastSkip"]["reason"], "qa_not_relevant")
        self.assertTrue(watch["lastSkip"]["would_draft"])
        self.assertIn("confidence=low", watch["lastSkip"]["detail"])
        self.assertIn("sender_id", watch["lastSkip"])
        self.assertEqual(watch["lastSkip"]["sender_id"], "ou_96a40f816ad3807bfa10e17f260134d7")
        self.assertTrue(any("would_draft=1" in line and "qa_not_relevant" in line for line in logs))
        with open(cfg["audit_log"], encoding="utf-8") as f:
            events = [json.loads(line) for line in f if line.strip()]
        self.assertEqual(events[-1]["event"], "skipped")
        self.assertTrue(events[-1]["would_draft"])

    def test_p2p_still_requires_keyword_and_question_marker(self):
        qa = self._qa_script({"ok": True, "answer": "should not be called", "relevant": False})
        cfg = self.make_config(env={"FEISHU_ORCA_QA_COMMAND": qa})
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        msg = self._msg()
        msg["content"] = "teleops系统架构"  # keyword but no question marker, p2p
        outcome = fp.process_new_message(cfg, store, state, audit, msg)
        self.assertEqual(outcome["action"], "skipped")
        self.assertEqual(outcome["reason"], "coarse_filter")
        self.assertEqual(state.data["personalWatch"]["lastSkip"]["reason"], "coarse_filter")
        self.assertEqual(state.data["personalWatch"]["lastSkip"]["detail"], "p2p_no_keyword_or_question_marker")
        self.assertEqual(store.snapshot()["drafts"], [])

        # Group message without any system keyword is still coarse-filtered and recorded.
        msg2 = self._group_msg("今天中午吃什么")
        outcome2 = fp.process_new_message(cfg, store, state, audit, msg2)
        self.assertEqual(outcome2["reason"], "coarse_filter")
        self.assertEqual(state.data["personalWatch"]["lastSkip"]["detail"], "group_no_system_keyword")
        self.assertEqual(store.snapshot()["drafts"], [])

    def test_external_group_draft_never_autosends_and_notification_marks_external(self):
        payload = {
            "ok": True, "answer": "teleops 系统架构由服务端与管理端等组成。",
            "confidence": "high", "confidence_reason": "有文档依据",
            "evidence": ["docs/overview.md"], "uncertain": False, "sensitive": False, "relevant": True,
        }
        qa = self._qa_script(payload)
        cfg = self.make_config(env={
            "FEISHU_ORCA_QA_COMMAND": qa,
            "FEISHU_AUTO_SEND_ENABLED": "1",
            "FEISHU_AUTO_SEND_DRY_RUN": "0",
            "FEISHU_AUTO_SEND_ALLOWED_CHATS": "oc_group",
        })
        store = fp.DraftStore(cfg["draft_store"])
        state = fp.StateStore(cfg["state_file"])
        audit = fp.AuditLog(cfg["audit_log"])
        msg = self._group_msg()
        msg["external"] = True
        outcome = fp.process_new_message(cfg, store, state, audit, msg)
        self.assertEqual(outcome["action"], "notified")
        self.assertTrue(outcome["external"])
        draft = store.snapshot()["drafts"][0]
        self.assertTrue(draft["external"])
        self.assertFalse(draft["would_auto_send"])
        self.assertIn("external_chat", draft["decision_reasons"])
        sends = [c for c in self.lark_calls() if c["args"][1] == "+messages-send"]
        self.assertEqual(len(sends), 1)
        notice = self._last_markdown(sends[-1])
        self.assertIn("（外部）", notice)
        self.assertIn("外部群/外部会话", notice)
        self.assertIn("external_chat", notice)
        self.assertEqual([c for c in self.lark_calls() if c["args"][1] == "+messages-reply"], [])
        with open(cfg["audit_log"], encoding="utf-8") as f:
            entries = [json.loads(line) for line in f if line.strip()]
        self.assertTrue(entries[0]["external"])
        self.assertFalse(entries[0]["auto_sent"])

    def test_built_in_orca_qa_runs_without_external_orca_qa_on_path(self):
        orca = os.path.join(self.bin_dir, "fake-orca")
        structured = {
            "relevant": True,
            "answer": "抽检是按包批量复核。",
            "confidence": "high",
            "confidence_reason": "有文档依据",
            "evidence": ["docs/overview.md"],
            "uncertain": False,
            "sensitive": False,
        }
        with open(orca, "w", encoding="utf-8") as f:
            f.write(textwrap.dedent("""#!/usr/bin/python3
import json, sys
args = sys.argv[1:]
body = %r
if args[:2] == ["terminal", "list"]:
    print(json.dumps({"ok": True, "result": {"terminals": [
        {"handle": "term_test", "title": "ORCA-QA Bridge", "connected": True}
    ]}}))
elif args[:2] == ["bot", "chats"]:
    print(json.dumps({"ok": True, "result": {"chats": [
        {"id": "chat_test", "title": "系统问答", "closed": False}
    ]}}))
elif args[:2] == ["orchestration", "send"]:
    print(json.dumps({"ok": True, "result": {"message": {
        "id": "msg_test", "to_handle": "orca_session_id:chat_test"
    }}}))
elif args[:2] == ["orchestration", "inbox"]:
    print(json.dumps({"ok": True, "result": {"messages": [
        {"type": "status", "payload": {"requestId": "msg_test"}, "body": json.dumps(body, ensure_ascii=False)}
    ]}}))
else:
    print(json.dumps({"ok": True}))
""" % structured))
        os.chmod(orca, 0o755)
        with open(os.path.join(self.home, "bot.json"), "w", encoding="utf-8") as f:
            json.dump({"name": "测试bot"}, f)

        old_path = os.environ.get("PATH", "")
        old_orca = os.environ.get("ORCA_CLI_COMMAND")
        old_home = os.environ.get("FEISHU_BOT_HOME")
        try:
            os.environ["PATH"] = self.bin_dir + ":/usr/bin:/bin:/usr/sbin:/sbin"
            os.environ["ORCA_CLI_COMMAND"] = orca
            os.environ.pop("FEISHU_BOT_HOME", None)
            self.assertIsNone(shutil.which("orca-qa"))
            script = os.path.join(SCRIPT_DIR, "orca_qa.py")
            cfg = self.make_config(env={"FEISHU_QA_SCRIPT": script})
            msg = self._msg()
            result = fp.run_qa(cfg, msg)
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["answer"], "抽检是按包批量复核。")
            self.assertEqual(result["confidence"], "high")
            self.assertEqual(result["evidence"], ["docs/overview.md"])
            self.assertTrue(result["relevant"])
            # qa/config.json only keeps the necessary session pointers and is auto-created.
            with open(os.path.join(self.home, "qa", "config.json"), encoding="utf-8") as f:
                state_cfg = json.load(f)
            self.assertEqual(state_cfg, {"terminal_handle": "term_test", "chat_id": "chat_test"})
        finally:
            os.environ["PATH"] = old_path
            if old_orca is None:
                os.environ.pop("ORCA_CLI_COMMAND", None)
            else:
                os.environ["ORCA_CLI_COMMAND"] = old_orca
            if old_home is None:
                os.environ.pop("FEISHU_BOT_HOME", None)
            else:
                os.environ["FEISHU_BOT_HOME"] = old_home

    def _last_markdown(self, call):
        return call.get("markdown", "") if isinstance(call, dict) else ""


class ScanTests(BaseCase):
    def test_scan_filters_self_bot_non_mention_and_owner_mention(self):
        chatlist = {
            "ok": True,
            "data": {
                "chats": [
                    {"chat_id": "oc_p2p", "chat_mode": "p2p", "chat_status": "normal",
                     "p2p_target_type": "user", "p2p_target_id": "ou_peer", "name": "同事"},
                    {"chat_id": "oc_bot", "chat_mode": "p2p", "chat_status": "normal",
                     "p2p_target_type": "user", "p2p_target_id": "ou_agent", "name": "agent"},
                    {"chat_id": "oc_grp", "chat_mode": "group", "chat_status": "normal", "name": "群"},
                ]
            },
        }
        self.write_response("CHATLIST", chatlist)
        messages = {
            "ok": True,
            "data": {
                "messages": [
                    {"message_id": "om_1", "create_time": "2026-12-30 10:01",
                     "content": json.dumps({"text": "hello"}), "msg_type": "text",
                     "sender": {"sender_type": "user", "id": "ou_peer", "name": "同事"}},
                    {"message_id": "om_2", "create_time": "2026-12-30 10:01",
                     "content": json.dumps({"text": "self"}), "msg_type": "text",
                     "sender": {"sender_type": "user", "id": "ou_owner", "name": "我"}},
                    {"message_id": "om_3", "create_time": "2026-12-30 10:01",
                     "content": json.dumps({"text": "from bot"}), "msg_type": "text",
                     "sender": {"sender_type": "app", "id": "ou_bot"}},
                    {"message_id": "om_4", "create_time": "2026-12-30 10:01",
                     "content": json.dumps({"text": "@_user_1 抽检是什么？"}), "msg_type": "text",
                     "mentions": [{"id": "ou_owner", "key": "@_user_1"}],
                     "sender": {"sender_type": "user", "id": "ou_member", "name": "成员"}},
                    {"message_id": "om_5", "create_time": "2026-12-30 10:01",
                     "content": json.dumps({"text": "群聊没@我"}), "msg_type": "text",
                     "sender": {"sender_type": "user", "id": "ou_member", "name": "成员"}},
                    {"message_id": "om_6", "create_time": "2026-12-30 09:59",
                     "content": json.dumps({"text": "旧消息"}), "msg_type": "text",
                     "sender": {"sender_type": "user", "id": "ou_peer", "name": "同事"}},
                ]
            },
        }
        p2p_path = os.path.join(self.root, "p2p.json")
        group_path = os.path.join(self.root, "group.json")
        by_id = {m["message_id"]: m for m in messages["data"]["messages"]}
        with open(p2p_path, "w", encoding="utf-8") as f:
            json.dump({"ok": True, "data": {"messages": [by_id[i] for i in ("om_1", "om_2", "om_3", "om_6")]}}, f, ensure_ascii=False)
        with open(group_path, "w", encoding="utf-8") as f:
            json.dump({"ok": True, "data": {"messages": [by_id[i] for i in ("om_4", "om_5")]}}, f, ensure_ascii=False)
        os.environ["LARK_MESSAGES_RESPONSE_oc_p2p"] = p2p_path
        os.environ["LARK_MESSAGES_RESPONSE_oc_grp"] = group_path
        cfg = self.make_config(doc={"personalWatch": {"skipPeerIds": ["ou_agent"]}})
        found, scanned = fp.scan_messages(cfg, "2026-12-30 10:00", set())
        self.assertEqual(scanned, 2)
        ids = [m["message_id"] for m in found]
        self.assertEqual(ids, ["om_1", "om_4"])
        self.assertEqual(found[1]["content"], "抽检是什么？")
        self.assertEqual(found[1]["chat_type"], "group")


    def test_other_tenant_same_name_account_mention_is_not_filtered_as_self(self):
        chatlist = {
            "ok": True,
            "data": {
                "chats": [
                    {"chat_id": "oc_grp", "chat_mode": "group", "chat_status": "normal", "name": "系统群"},
                ]
            },
        }
        self.write_response("CHATLIST", chatlist)
        messages = {
            "ok": True,
            "data": {
                "messages": [
                    {
                        "message_id": "om_other_tenant",
                        "create_time": "2026-12-30 10:01",
                        "content": json.dumps({"text": "@_user_1 teleops系统架构"}, ensure_ascii=False),
                        "msg_type": "text",
                        "mentions": [{"id": "ou_owner", "key": "@_user_1"}],
                        "sender": {
                            "sender_type": "user",
                            "id": "ou_96a40f816ad3807bfa10e17f260134d7",
                            "name": "吴多智/吴小智",
                        },
                    },
                    {
                        "message_id": "om_owner_self",
                        "create_time": "2026-12-30 10:01",
                        "content": json.dumps({"text": "@_user_1 自己发的"}, ensure_ascii=False),
                        "msg_type": "text",
                        "mentions": [{"id": "ou_owner", "key": "@_user_1"}],
                        "sender": {"sender_type": "user", "id": "ou_owner", "name": "吴多智"},
                    },
                ]
            },
        }
        self.write_response("MESSAGES", messages)
        cfg = self.make_config()
        found, scanned = fp.scan_messages(cfg, "2026-12-30 10:00", set())
        self.assertEqual(scanned, 1)
        ids = [m["message_id"] for m in found]
        self.assertEqual(ids, ["om_other_tenant"])
        self.assertEqual(found[0]["sender_id"], "ou_96a40f816ad3807bfa10e17f260134d7")
        self.assertEqual(found[0]["sender"], "吴多智/吴小智")
        self.assertEqual(found[0]["content"], "teleops系统架构")
        # Group short phrase with a system keyword passes the group candidate filter.
        self.assertTrue(fp.is_group_system_candidate(found[0]["content"], cfg["personal_watch"]["system_keywords"]))
        # Private chats still require both keyword and question marker.
        self.assertFalse(fp.is_system_question_candidate(found[0]["content"], cfg["personal_watch"]["system_keywords"]))


    def test_scan_records_chat_external_flag(self):
        chatlist = {
            "ok": True,
            "data": {"chats": [
                {"chat_id": "oc_ext", "chat_mode": "group", "chat_status": "normal", "name": "外部群", "external": True},
                {"chat_id": "oc_int", "chat_mode": "group", "chat_status": "normal", "name": "内部群", "external": False},
            ]},
        }
        self.write_response("CHATLIST", chatlist)
        by_chat = {
            "oc_ext": [{"message_id": "om_e1", "create_time": "2026-12-30 10:01",
                        "content": json.dumps({"text": "@_user_1 teleops系统架构"}, ensure_ascii=False),
                        "msg_type": "text", "mentions": [{"id": "ou_owner", "key": "@_user_1"}],
                        "sender": {"sender_type": "user", "id": "ou_other", "name": "同事"}}],
            "oc_int": [{"message_id": "om_i1", "create_time": "2026-12-30 10:01",
                        "content": json.dumps({"text": "@_user_1 接口报错"}, ensure_ascii=False),
                        "msg_type": "text", "mentions": [{"id": "ou_owner", "key": "@_user_1"}],
                        "sender": {"sender_type": "user", "id": "ou_peer", "name": "同事2"}}],
        }
        for cid, msgs in by_chat.items():
            path = os.path.join(self.root, cid + ".json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump({"ok": True, "data": {"messages": msgs}}, f, ensure_ascii=False)
            os.environ["LARK_MESSAGES_RESPONSE_" + cid] = path
        cfg = self.make_config()
        found, _ = fp.scan_messages(cfg, "2026-12-30 10:00", set())
        by_id = {m["message_id"]: m for m in found}
        self.assertTrue(by_id["om_e1"]["external"])
        self.assertFalse(by_id["om_i1"]["external"])


class OrcaQaParsingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("orca_qa", os.path.join(SCRIPT_DIR, "orca_qa.py"))
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    def test_parse_structured_json_and_fenced(self):
        raw = json.dumps({
            "relevant": True, "answer": "答", "confidence": "high",
            "confidence_reason": "有依据", "evidence": ["a.md"], "uncertain": False, "sensitive": False,
        })
        parsed = self.mod.parse_structured_answer(raw)
        self.assertEqual(parsed["confidence"], "high")
        self.assertEqual(parsed["evidence"], ["a.md"])
        self.assertFalse(parsed["uncertain"])
        fenced = "```json\n" + raw + "\n```"
        self.assertEqual(self.mod.parse_structured_answer(fenced)["answer"], "答")

    def test_plain_text_fallback_is_low_and_uncertain(self):
        parsed = self.mod.parse_structured_answer("这是旧版纯文本答案")
        self.assertEqual(parsed["answer"], "这是旧版纯文本答案")
        self.assertEqual(parsed["confidence"], "low")
        self.assertTrue(parsed["uncertain"])
        self.assertEqual(parsed["evidence"], [])
        self.assertFalse(parsed["structured"])


class OrcaQaInstructionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("orca_qa", os.path.join(SCRIPT_DIR, "orca_qa.py"))
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    def _clean_env(self):
        keys = (
            "FEISHU_QA_INSTRUCTION", "FEISHU_QA_PROMPT_FILE", "FEISHU_QA_DOMAIN",
            "FEISHU_QA_EXAMPLE", "FEISHU_QA_DOCS_ROOT", "FEISHU_QA_KB_SEARCH_COMMAND",
        )
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in keys:
            os.environ.pop(key, None)

    def test_default_template_is_generic_and_renders_placeholders(self):
        self._clean_env()
        root = tempfile.mkdtemp(prefix="orca-qa-instr-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", os.path.join(root, "missing.json")):
            text = self.mod.build_instruction("如何配置权限？", "张三", "私聊")
        self.assertIn("如何配置权限？", text)
        self.assertIn("张三", text)
        self.assertIn("私聊", text)
        self.assertIn("内部系统", text)
        self.assertNotIn("teleops", text.lower())
        self.assertNotIn("公司内部系统", text)
        self.assertNotIn("{question}", text)
        self.assertNotIn("{asker}", text)
        self.assertNotIn("{source}", text)
        self.assertIn('"relevant": true', text)
        # Literal JSON braces in the template survive rendering.
        self.assertIn('"confidence": "high"', text)

    def test_custom_instruction_env_and_domain_example(self):
        self._clean_env()
        root = tempfile.mkdtemp(prefix="orca-qa-instr-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        os.environ["FEISHU_QA_INSTRUCTION"] = "自定义模板｜{asker}｜{source}｜{question}｜领域={domain}"
        os.environ["FEISHU_QA_DOMAIN"] = "内部业务平台"
        os.environ["FEISHU_QA_EXAMPLE"] = "某系统架构"
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", os.path.join(root, "missing.json")):
            text = self.mod.build_instruction("Q?", "李四", "群：测试")
        self.assertEqual(text, "自定义模板｜李四｜群：测试｜Q?｜领域=内部业务平台")

        # Default template uses domain/example when provided.
        os.environ.pop("FEISHU_QA_INSTRUCTION")
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", os.path.join(root, "missing.json")):
            default_with_example = self.mod.build_instruction("某系统架构是什么？", "李四", "群")
        self.assertIn("内部业务平台", default_with_example)
        self.assertIn("哪怕只是像「某系统架构」这样的短名词短语", default_with_example)

    def test_prompt_file_env_and_bridge_config_instruction(self):
        self._clean_env()
        root = tempfile.mkdtemp(prefix="orca-qa-instr-")
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        prompt_file = os.path.join(root, "prompt.md")
        with open(prompt_file, "w", encoding="utf-8") as f:
            f.write("文件模板：{asker} 在 {source} 问 {question}\n保留字面花括号 {\"answer\": true}")
        os.environ["FEISHU_QA_PROMPT_FILE"] = prompt_file
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", os.path.join(root, "missing.json")):
            text = self.mod.build_instruction("怎么用？", "王五", "私聊")
        self.assertIn("文件模板：王五 在 私聊 问 怎么用？", text)
        self.assertIn('{"answer": true}', text)

        # Bridge-config qa.promptFile works when env is absent.
        os.environ.pop("FEISHU_QA_PROMPT_FILE")
        cfg_file = os.path.join(root, "bridge-config.json")
        with open(cfg_file, "w", encoding="utf-8") as f:
            json.dump({"qa": {"promptFile": prompt_file}}, f)
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", cfg_file):
            text2 = self.mod.build_instruction("怎么用？", "赵六", "群")
        self.assertIn("文件模板：赵六 在 群 问 怎么用？", text2)

        # Bridge-config qa.instruction is used when no prompt file is configured.
        with open(cfg_file, "w", encoding="utf-8") as f:
            json.dump({"qa": {"instruction": "配置指令模板 {question}"}}, f)
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", cfg_file):
            text3 = self.mod.build_instruction("配置问题", "赵六", "群")
        self.assertEqual(text3, "配置指令模板 配置问题")

        # Env instruction wins over bridge-config promptFile.
        os.environ["FEISHU_QA_INSTRUCTION"] = "环境优先 {question}"
        with mock.patch.object(self.mod, "BRIDGE_CONFIG_PATH", cfg_file):
            text4 = self.mod.build_instruction("P", "A", "S")
        self.assertEqual(text4, "环境优先 P")


if __name__ == "__main__":
    unittest.main()
