#!/usr/bin/env python3
"""Unit tests for feishu_personal.py and orca_qa.py (stdlib unittest, no network)."""
import importlib.util
import json
import os
import shutil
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


if __name__ == "__main__":
    unittest.main()
