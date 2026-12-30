#!/usr/bin/env python3
"""Personal assistant capabilities for the Feishu bridge (stdlib only).

Everything here is generic: owner ids, paths and policy come from environment
variables set by the Orca plugin or from <botHome>/feishu/bridge-config.json.
No person-specific constant is baked in.

Responsibilities
- draft store (compatible with the old qa/drafts.json script)
- shared idempotent "reply as the owner" sender (reaction / command / autoSend)
- personal message watch (p2p + group @owner via lark-cli user identity)
- Orca QA invocation + structured answer parsing
- autoSend policy evaluation (decided in code, never by the model)
- reaction event handling
- owner bot command handling (回复/发/取消/草稿/看)
- audit log + status file for the plugin panel
"""
import datetime
import html
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

DEFAULT_REACTION_EMOJIS = ["OK", "THUMBSUP", "DONE", "CHECK_MARK", "WHITE_HEAVY_CHECK_MARK"]
DEFAULT_CONFIDENCE = "high"
CONFIDENCE_RANK = {"low": 1, "medium": 2, "high": 3}
DEFAULT_MAX_PER_HOUR = 5
DEFAULT_POLL_SECONDS = 60
DEFAULT_MAX_CHATS = 20
DEFAULT_QA_TIMEOUT = 180

DEFAULT_UNCERTAIN_PHRASES = [
    "不确定", "建议确认", "需要确认", "待确认", "可能", "也许", "大概",
    "似乎", "应该是", "无法确定", "不能确定", "存疑", "需人工", "请确认", "确认一下",
]

# Broad, generic company-system vocabulary; extend locally via config if needed.
DEFAULT_SYSTEM_KEYWORDS = [
    "系统", "平台", "功能", "数据", "权限", "接口", "流程", "规则", "配置", "状态",
    "字段", "工作流", "任务", "作业", "质检", "抽检", "标定", "采集", "遥操", "页面",
    "看板", "报表", "导出", "导入", "报错", "错误", "异常", "日志", "发布", "上线",
    "部署", "迁移", "数据库", "服务", "server", "api", "账号", "角色", "通知",
    "事件", "回调", "调度", "节点", "版本", "分支", "仓库", "代码", "脚本",
]
QUESTION_MARKERS = [
    "?", "？", "吗", "怎么", "如何", "为什么", "为何", "什么", "区别", "能否",
    "是否", "可以", "在哪", "请问", "问下", "咨询", "是不是", "有没有", "需要", "确认",
]

SEND_LATEST_COMMANDS = {
    "回复", "发", "回", "发送", "发吧", "回吧", "回复吧",
    "好", "好的", "可以", "ok", "确认",
}
ID_RE = r"([A-Za-z0-9][A-Za-z0-9_-]{0,31})"
SEND_ID_RE = re.compile(r"^(?:发|发送|回|回复)\s*#?" + ID_RE + r"$")
CANCEL_RE = re.compile(r"^取消\s*#?" + ID_RE + r"$")
SHOW_RE = re.compile(r"^看\s*#?" + ID_RE + r"$")
TRUST_RE = re.compile(r"^信任\s*#?" + ID_RE + r"$")
DISTRUST_RE = re.compile(r"^不信任\s+(.+)$")
LIST_COMMANDS = {"草稿", "待发"}
WHITELIST_COMMANDS = {"白名单"}
AUTO_ON_COMMANDS = {"开启自动发送"}
AUTO_OFF_COMMANDS = {"关闭自动发送"}
ERROR_LINE_RE = re.compile(r"error|failed|失败|错误|异常|timeout|crash", re.I)


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------
def now_iso():
    return datetime.datetime.now().isoformat(timespec="seconds")


def now_minute():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M")


def now_ms():
    return int(time.time() * 1000)


def expand_home(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    if raw == "~":
        return os.path.expanduser("~")
    if raw.startswith("~/") or raw.startswith("~\\"):
        return os.path.join(os.path.expanduser("~"), raw[2:])
    return os.path.abspath(raw)


def parse_bool(value, default=False):
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("1", "true", "yes", "on", "y"):
            return True
        if low in ("0", "false", "no", "off", "n"):
            return False
    return default


def parse_int(value, default, minimum=None, maximum=None):
    try:
        parsed = int(float(value))
    except (TypeError, ValueError):
        return default
    if minimum is not None and parsed < minimum:
        return default
    if maximum is not None and parsed > maximum:
        return default
    return parsed


def split_list(value):
    if isinstance(value, list):
        items = [str(x).strip() for x in value]
    elif isinstance(value, str):
        items = [x.strip() for x in re.split(r"[,，\n]", value)]
    else:
        items = []
    return [x for x in items if x]


def load_json_file(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        return doc if isinstance(doc, type(default)) else default
    except Exception:
        return default


def save_json_atomic(path, doc, mode=0o600):
    directory = os.path.dirname(path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=2)
    try:
        os.chmod(tmp, mode)
    except Exception:
        pass
    os.replace(tmp, path)


class FileLock:
    """O_CREAT|O_EXCL lock compatible with the shared-lock conventions here."""

    def __init__(self, path, timeout=60.0, stale=300.0, poll=0.01):
        self.path = path
        self.timeout = timeout
        self.stale = stale
        self.poll = poll
        self.fd = None

    def __enter__(self):
        directory = os.path.dirname(self.path)
        if directory:
            os.makedirs(directory, exist_ok=True)
        deadline = time.time() + self.timeout
        while True:
            try:
                self.fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                os.write(self.fd, json.dumps({"pid": os.getpid(), "at": now_ms()}).encode("utf-8"))
                return self
            except FileExistsError:
                try:
                    mtime = os.path.getmtime(self.path)
                    if time.time() - mtime > self.stale:
                        os.unlink(self.path)
                        continue
                except FileNotFoundError:
                    continue
                except Exception:
                    pass
                if time.time() >= deadline:
                    raise TimeoutError(f"lock timeout: {self.path}")
                time.sleep(self.poll)

    def __exit__(self, exc_type, exc, tb):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except Exception:
                pass
            self.fd = None
        try:
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        except Exception:
            pass
        return False


# ---------------------------------------------------------------------------
# configuration
# ---------------------------------------------------------------------------
def _env(env, name):
    value = env.get(name)
    return value.strip() if isinstance(value, str) else value


def _pick_bool(env, env_name, conf, conf_key, default):
    raw = _env(env, env_name)
    if raw not in (None, ""):
        return parse_bool(raw, default)
    if isinstance(conf, dict) and conf_key in conf:
        return parse_bool(conf.get(conf_key), default)
    return default


def _pick_str(env, env_name, conf, conf_key, default):
    raw = _env(env, env_name)
    if raw not in (None, ""):
        return raw
    if isinstance(conf, dict):
        value = conf.get(conf_key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return default


def _pick_list(env, env_name, conf, conf_key, default):
    raw = _env(env, env_name)
    if raw not in (None, ""):
        items = split_list(raw)
        if items:
            return items
    if isinstance(conf, dict) and conf_key in conf:
        items = split_list(conf.get(conf_key))
        if items:
            return items
    return list(default)


def build_config(home, env, doc, owner_open_id="", owner_chat_id=""):
    """Merge env (plugin settings), bridge-config.json and safe generic defaults."""
    env = env or {}
    doc = doc if isinstance(doc, dict) else {}
    pw = doc.get("personalWatch") if isinstance(doc.get("personalWatch"), dict) else {}
    auto = doc.get("autoSend") if isinstance(doc.get("autoSend"), dict) else {}
    reactions = doc.get("reactions") if isinstance(doc.get("reactions"), dict) else {}
    qa = doc.get("qa") if isinstance(doc.get("qa"), dict) else {}

    state_dir = expand_home(
        _pick_str(env, "FEISHU_STATE_DIR", doc, "stateDir", "") or os.path.join(home, "logs")
    )
    draft_store = expand_home(
        _pick_str(env, "FEISHU_DRAFT_STORE", doc, "draftStore", "") or os.path.join(home, "qa", "drafts.json")
    )
    draft_dir = os.path.dirname(draft_store) or os.path.join(home, "qa")
    audit_log = expand_home(
        _pick_str(env, "FEISHU_AUDIT_LOG", doc, "auditLog", "") or os.path.join(draft_dir, "audit.jsonl")
    )

    emojis = _pick_list(env, "FEISHU_REACTION_EMOJIS", doc, "reactionEmojis", [])
    if not emojis and isinstance(reactions, dict):
        emojis = split_list(reactions.get("emojis"))
    emojis = [e.upper() for e in emojis] or list(DEFAULT_REACTION_EMOJIS)

    allowed_chats = _pick_list(env, "FEISHU_AUTO_SEND_ALLOWED_CHATS", auto, "allowedChats", [])
    deny_keywords = _pick_list(env, "FEISHU_AUTO_SEND_DENY_KEYWORDS", auto, "denyKeywords", [])
    uncertain_phrases = _pick_list(
        env, "FEISHU_AUTO_SEND_UNCERTAIN_PHRASES", auto, "uncertainPhrases", DEFAULT_UNCERTAIN_PHRASES
    )
    system_keywords = _pick_list(
        env, "FEISHU_SYSTEM_KEYWORDS", pw, "systemQuestionKeywords", DEFAULT_SYSTEM_KEYWORDS
    )
    skip_peer_ids = _pick_list(env, "FEISHU_SKIP_PEER_IDS", pw, "skipPeerIds", [])
    if not skip_peer_ids and "skipPeerIds" in doc:
        skip_peer_ids = split_list(doc.get("skipPeerIds"))

    min_conf = _pick_str(env, "FEISHU_AUTO_SEND_MIN_CONFIDENCE", auto, "minConfidence", DEFAULT_CONFIDENCE).lower()
    if min_conf not in CONFIDENCE_RANK:
        min_conf = DEFAULT_CONFIDENCE

    poll_seconds = parse_int(
        _env(env, "FEISHU_POLL_SECONDS") if _env(env, "FEISHU_POLL_SECONDS") not in (None, "") else pw.get("pollSeconds"),
        DEFAULT_POLL_SECONDS, minimum=1,
    )
    max_chats = parse_int(
        _env(env, "FEISHU_MAX_CHATS") if _env(env, "FEISHU_MAX_CHATS") not in (None, "") else pw.get("maxChats"),
        DEFAULT_MAX_CHATS, minimum=1, maximum=200,
    )
    max_per_hour = parse_int(
        _env(env, "FEISHU_AUTO_SEND_MAX_PER_HOUR")
        if _env(env, "FEISHU_AUTO_SEND_MAX_PER_HOUR") not in (None, "")
        else auto.get("maxPerHour"),
        DEFAULT_MAX_PER_HOUR, minimum=0, maximum=1000,
    )
    qa_timeout = parse_int(
        _env(env, "FEISHU_QA_TIMEOUT") if _env(env, "FEISHU_QA_TIMEOUT") not in (None, "") else doc.get("orcaQaTimeout"),
        DEFAULT_QA_TIMEOUT, minimum=5, maximum=1800,
    )
    orca_qa_command = _pick_str(env, "FEISHU_ORCA_QA_COMMAND", doc, "orcaQaCommand", "")
    orca_qa_script = _env(env, "FEISHU_QA_SCRIPT") or ""
    if not orca_qa_script and isinstance(qa, dict) and isinstance(qa.get("script"), str):
        orca_qa_script = qa.get("script").strip()
    orca_qa_script = expand_home(orca_qa_script) if orca_qa_script else ""

    return {
        "home": home,
        "owner_open_id": (owner_open_id or _pick_str(env, "FEISHU_OWNER_OPEN_ID", doc, "ownerOpenId", "")).strip(),
        "owner_chat_id": (owner_chat_id or _pick_str(env, "FEISHU_OWNER_CHAT_ID", doc, "ownerChatId", "")).strip(),
        "state_dir": state_dir,
        "state_file": os.path.join(state_dir, "feishu-personal-state.json"),
        "cursor_file": os.path.join(state_dir, "feishu-personal-watch.json"),
        "draft_store": draft_store,
        "audit_log": audit_log,
        "reaction_emojis": emojis,
        "orca_qa_command": orca_qa_command,
        "orca_qa_script": orca_qa_script,
        "qa_timeout": qa_timeout,
        "qa": {
            "docs_root": _pick_str(env, "FEISHU_QA_DOCS_ROOT", qa, "docsRoot", ""),
            "kb_search_command": _pick_str(env, "FEISHU_QA_KB_SEARCH_COMMAND", qa, "kbSearchCommand", ""),
            "instruction": _pick_str(env, "FEISHU_QA_INSTRUCTION", qa, "instruction", ""),
            "prompt_file": _pick_str(env, "FEISHU_QA_PROMPT_FILE", qa, "promptFile", ""),
            "domain": _pick_str(env, "FEISHU_QA_DOMAIN", qa, "domain", ""),
            "example": _pick_str(env, "FEISHU_QA_EXAMPLE", qa, "example", ""),
        },
        "personal_watch": {
            "enabled": _pick_bool(env, "FEISHU_PERSONAL_WATCH_ENABLED", pw, "enabled", False),
            "poll_seconds": poll_seconds,
            "watch_p2p": _pick_bool(env, "FEISHU_WATCH_P2P", pw, "watchP2P", True),
            "watch_groups": _pick_bool(env, "FEISHU_WATCH_GROUPS", pw, "watchGroups", True),
            "max_chats": max_chats,
            "system_keywords": system_keywords,
            "skip_peer_ids": skip_peer_ids,
        },
        "auto_send": {
            "enabled": _pick_bool(env, "FEISHU_AUTO_SEND_ENABLED", auto, "enabled", False),
            "dry_run": _pick_bool(env, "FEISHU_AUTO_SEND_DRY_RUN", auto, "dryRun", False),
            "min_confidence": min_conf,
            "allowed_chats": allowed_chats,
            "deny_keywords": deny_keywords,
            "max_per_hour": max_per_hour,
            "uncertain_phrases": uncertain_phrases,
        },
    }


def auto_send_state_view(cfg):
    policy = cfg["auto_send"]
    return {
        "enabled": bool(policy["enabled"]),
        "dryRun": bool(policy["dry_run"]),
        "minConfidence": policy["min_confidence"],
        "allowedChats": list(policy["allowed_chats"]),
        "denyKeywords": list(policy["deny_keywords"]),
        "maxPerHour": int(policy["max_per_hour"]),
        "uncertainPhrases": list(policy["uncertain_phrases"]),
    }


def publish_auto_send_state(cfg, state):
    """Update the panel state file with the effective autoSend policy."""
    if state is None:
        return

    def mutate(doc):
        doc["autoSend"] = auto_send_state_view(cfg)

    state.update(mutate)


def bridge_config_path(cfg):
    home = str(cfg.get("home") or "").strip()
    if not home:
        return ""
    return os.path.join(home, "feishu", "bridge-config.json")


def persist_auto_send_config(cfg):
    """Write autoSend runtime changes back to bridge-config.json (preserving other keys)."""
    path = bridge_config_path(cfg)
    if not path:
        return False
    doc = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                loaded = json.load(f)
            if not isinstance(loaded, dict):
                return False
            doc = loaded
        except Exception:
            return False
    auto = doc.get("autoSend") if isinstance(doc.get("autoSend"), dict) else {}
    policy = cfg["auto_send"]
    auto["enabled"] = bool(policy["enabled"])
    auto["dryRun"] = bool(policy["dry_run"])
    auto["allowedChats"] = list(policy["allowed_chats"])
    doc["autoSend"] = auto
    try:
        save_json_atomic(path, doc, mode=0o600)
        return True
    except Exception:
        return False


# ---------------------------------------------------------------------------
# status file (panel reads this)
# ---------------------------------------------------------------------------
class StateStore:
    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        existing = load_json_file(path, {})
        self.data = existing if isinstance(existing, dict) else {}
        self.data.setdefault("consumers", {})
        self.data.setdefault("personalWatch", {})
        self.data.setdefault("errors", [])
        self.data.setdefault("updatedAt", None)
        self.data.setdefault("heartbeatAt", None)
        if not isinstance(self.data.get("errors"), list):
            self.data["errors"] = []

    def _write_locked(self):
        self.data["updatedAt"] = now_iso()
        self.data["heartbeatAt"] = now_ms()
        try:
            save_json_atomic(self.path, self.data)
        except Exception:
            pass

    def update(self, mutator):
        with self.lock:
            mutator(self.data)
            self._write_locked()

    def heartbeat(self):
        self.update(lambda _d: None)

    def set_consumer(self, name, state, pid=None, last_error=None, event_key=None):
        def mutate(doc):
            consumers = doc.setdefault("consumers", {})
            entry = consumers.get(name) if isinstance(consumers.get(name), dict) else {}
            entry["state"] = state
            entry["pid"] = pid
            if event_key:
                entry["eventKey"] = event_key
            if state in ("online", "starting"):
                entry["startedAt"] = now_iso()
                entry["lastError"] = None
            if state == "online":
                entry["heartbeatAt"] = now_ms()
            if last_error is not None:
                entry["lastError"] = str(last_error)[:300]
            consumers[name] = entry

        self.update(mutate)

    def update_watch(self, **fields):
        def mutate(doc):
            watch = doc.setdefault("personalWatch", {})
            watch.update(fields)

        self.update(mutate)

    def increment_watch(self, key, amount=1):
        def mutate(doc):
            watch = doc.setdefault("personalWatch", {})
            try:
                current = int(watch.get(key) or 0)
            except Exception:
                current = 0
            watch[key] = current + amount

        self.update(mutate)

    def note_skip(self, record):
        """Record why a watched message was skipped (lastSkip + recentSkips + counters)."""
        def mutate(doc):
            watch = doc.setdefault("personalWatch", {})
            try:
                watch["skipped"] = int(watch.get("skipped") or 0) + 1
            except Exception:
                watch["skipped"] = 1
            if record.get("would_draft"):
                try:
                    watch["wouldDrafts"] = int(watch.get("wouldDrafts") or 0) + 1
                except Exception:
                    watch["wouldDrafts"] = 1
            watch["lastSkip"] = record
            recent = watch.get("recentSkips") if isinstance(watch.get("recentSkips"), list) else []
            recent.append(record)
            watch["recentSkips"] = recent[-20:]

        self.update(mutate)

    def record_error(self, message):
        def mutate(doc):
            errors = doc.setdefault("errors", [])
            errors.append({"ts": now_iso(), "message": str(message)[:400]})
            del errors[:-20]

        self.update(mutate)


# ---------------------------------------------------------------------------
# lark-cli wrappers
# ---------------------------------------------------------------------------
def run_lark(args, timeout=40):
    return subprocess.run(["lark-cli"] + list(args), capture_output=True, text=True, timeout=timeout)


def parse_json_output(stdout):
    if not stdout:
        return {}
    index = stdout.find("{")
    if index < 0:
        return {}
    try:
        return json.loads(stdout[index:])
    except Exception:
        return {}


def extract_message_id(doc):
    if not isinstance(doc, dict):
        return ""
    for candidate in (doc.get("data"), doc.get("result")):
        if isinstance(candidate, dict):
            mid = candidate.get("message_id") or candidate.get("id")
            if mid:
                return str(mid)
    mid = doc.get("message_id") or doc.get("id")
    return str(mid) if mid else ""


def _write_tmp_text(prefix, text):
    tmp_dir = "/tmp"
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", prefix)[:80]
    path = os.path.join(tmp_dir, f"feishu-{safe}-{os.getpid()}-{int(time.time() * 1000)}.txt")
    with open(path, "w", encoding="utf-8") as f:
        f.write(str(text).rstrip() + "\n")
    return path


def send_bot_markdown(chat_id, text, idempotency_key=None, timeout=40):
    if not chat_id:
        return {"ok": False, "message_id": "", "error": "missing owner chat id"}
    path = _write_tmp_text("bot", text)
    try:
        args = [
            "im", "+messages-send", "--as", "bot", "--chat-id", chat_id,
            "--markdown", f"@{path}", "--json",
        ]
        if idempotency_key:
            args += ["--idempotency-key", idempotency_key[:50]]
        p = run_lark(args, timeout=timeout)
        doc = parse_json_output(p.stdout)
        ok = bool(doc.get("ok")) or doc.get("code") == 0
        if not ok and p.returncode == 0 and '"ok": true' in (p.stdout or ""):
            ok = True
        if not ok and ("already" in (p.stdout or "").lower() or "duplicate" in (p.stdout or "").lower()):
            ok = True
        return {
            "ok": ok,
            "message_id": extract_message_id(doc),
            "error": "" if ok else ((p.stderr or p.stdout or "").strip()[:300] or f"rc={p.returncode}"),
        }
    except Exception as exc:
        return {"ok": False, "message_id": "", "error": str(exc)[:300]}
    finally:
        try:
            os.unlink(path)
        except Exception:
            pass


def send_user_reply(message_id, text, idempotency_key, timeout=45):
    path = _write_tmp_text("reply", text)
    try:
        args = [
            "im", "+messages-reply", "--as", "user", "--message-id", message_id,
            "--markdown", f"@{path}", "--idempotency-key", idempotency_key[:50], "--json",
        ]
        p = run_lark(args, timeout=timeout)
        doc = parse_json_output(p.stdout)
        ok = bool(doc.get("ok")) or doc.get("code") == 0
        if not ok:
            raw = f"{p.stdout}\n{p.stderr}".lower()
            if "already" in raw or "duplicate" in raw:
                ok = True
        return {
            "ok": ok,
            "message_id": extract_message_id(doc),
            "error": "" if ok else ((p.stderr or p.stdout or "").strip()[:300] or f"rc={p.returncode}"),
        }
    except Exception as exc:
        return {"ok": False, "message_id": "", "error": str(exc)[:300]}
    finally:
        try:
            os.unlink(path)
        except Exception:
            pass


def find_notify_message_id(owner_chat_id, draft_id):
    """Fallback lookup: find the bot message containing `草稿 #<id>` in the owner chat."""
    try:
        p = run_lark([
            "im", "+chat-messages-list", "--as", "bot", "--chat-id", owner_chat_id,
            "--order", "desc", "--page-size", "5", "--no-reactions", "--json",
        ], timeout=30)
        doc = parse_json_output(p.stdout)
        messages = ((doc.get("data") or {}).get("messages") or [])
        marker = f"草稿 #{draft_id}"
        for item in messages:
            if marker in str(item.get("content") or ""):
                return str(item.get("message_id") or "")
    except Exception:
        pass
    return ""


# ---------------------------------------------------------------------------
# draft store
# ---------------------------------------------------------------------------
class DraftStore:
    def __init__(self, path):
        self.path = path
        self.lock_path = path + ".lock"
        self.thread_lock = threading.RLock()

    def _load_unlocked(self):
        doc = load_json_file(self.path, {"drafts": []})
        if not isinstance(doc, dict) or not isinstance(doc.get("drafts"), list):
            doc = {"drafts": []}
        return doc

    def _save_unlocked(self, doc):
        save_json_atomic(self.path, doc)

    class _Guard:
        def __init__(self, store):
            self.store = store
            self.file_lock = None

        def __enter__(self):
            self.store.thread_lock.acquire()
            try:
                self.file_lock = FileLock(self.store.lock_path, timeout=60.0, stale=300.0)
                self.file_lock.__enter__()
                return self.store._load_unlocked()
            except Exception:
                self.store.thread_lock.release()
                raise

        def __exit__(self, exc_type, exc, tb):
            try:
                if self.file_lock is not None:
                    self.file_lock.__exit__(exc_type, exc, tb)
            finally:
                self.store.thread_lock.release()
            return False

    def locked(self):
        """Yield the loaded document; caller mutates it and calls save() while inside."""
        return DraftStore._Guard(self)

    def save(self, doc):
        self._save_unlocked(doc)

    def load(self):
        return self._load_unlocked()

    def snapshot(self):
        with self.locked() as doc:
            return json.loads(json.dumps(doc, ensure_ascii=False))

    def update(self, mutator):
        with self.locked() as doc:
            result = mutator(doc)
            self.save(doc)
            return result


def new_draft_id(drafts, message_id):
    used = {str(x.get("id")) for x in drafts if isinstance(x, dict)}
    base = re.sub(r"[^a-z0-9]", "", str(message_id or "draft").replace("om_", "").lower())[-4:] or "draft"
    candidate = base
    index = 2
    while candidate in used:
        candidate = f"{base}{index}"
        index += 1
    return candidate


def find_draft(drafts, draft_id):
    for item in drafts:
        if isinstance(item, dict) and str(item.get("id")) == str(draft_id):
            return item
    return None


def pending_drafts(drafts):
    out = [d for d in drafts if isinstance(d, dict) and d.get("status") == "pending"]
    out.sort(key=lambda d: str(d.get("created_at") or ""))
    return out


def latest_pending(drafts):
    pending = pending_drafts(drafts)
    return pending[-1] if pending else None


def count_sent_last_hour(drafts, now=None):
    now_ts = time.time() if now is None else now
    count = 0
    for item in drafts:
        if not isinstance(item, dict):
            continue
        if not item.get("auto_sent") or item.get("status") != "sent":
            continue
        stamp = item.get("sent_at")
        try:
            ts = time.mktime(time.strptime(str(stamp), "%Y-%m-%dT%H:%M:%S"))
        except Exception:
            continue
        if now_ts - ts <= 3600:
            count += 1
    return count


# ---------------------------------------------------------------------------
# audit log
# ---------------------------------------------------------------------------
class AuditLog:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def append(self, entry):
        payload = {"ts": now_iso(), **entry}
        with self.lock:
            try:
                os.makedirs(os.path.dirname(self.path), exist_ok=True)
                with open(self.path, "a", encoding="utf-8") as f:
                    f.write(json.dumps(payload, ensure_ascii=False) + "\n")
            except Exception:
                pass


def audit_fields(draft):
    return {
        "id": draft.get("id"),
        "source": draft.get("source"),
        "chat_type": draft.get("chat_type"),
        "chat_id": draft.get("chat_id"),
        "chat_name": draft.get("chat_name"),
        "sender": draft.get("sender"),
        "sender_id": draft.get("sender_id"),
        "message_id": draft.get("message_id"),
        "question": draft.get("question"),
        "answer": draft.get("answer"),
        "confidence": draft.get("confidence"),
        "confidence_reason": draft.get("confidence_reason"),
        "evidence": draft.get("evidence") or [],
        "uncertain": bool(draft.get("uncertain")),
        "sensitive": bool(draft.get("sensitive")),
        "auto_sent": bool(draft.get("auto_sent")),
        "external": bool(draft.get("external")),
        "status": draft.get("status"),
        "sent_at": draft.get("sent_at"),
        "notify_message_id": draft.get("notify_message_id"),
    }


def lookup_chat_external(cfg, chat_id, chat_type=""):
    """Resolve a chat's `external` flag from lark-cli chat-list (for legacy drafts without it)."""
    if not chat_id:
        return None
    kinds = ["group"] if chat_type == "group" else ["p2p"] if chat_type == "p2p" else ["p2p", "group"]
    for kind in kinds:
        try:
            doc = _lark_json([
                "im", "+chat-list", "--as", "user", f"--types={kind}",
                "--page-size", "100", "--sort", "active_time", "--json",
            ], timeout=30)
        except Exception:
            continue
        for chat in ((doc.get("data") or {}).get("chats") or []):
            if str(chat.get("chat_id") or "") == str(chat_id):
                return parse_bool(chat.get("external"), False)
    return None


def format_external_block_receipt(draft):
    draft = draft if isinstance(draft, dict) else {}
    if draft.get("chat_type") == "group":
        label = f"外部群「{draft.get('chat_name') or draft.get('chat_id') or '未知群'}」"
    else:
        label = f"外部会话「{draft.get('sender') or draft.get('chat_name') or draft.get('chat_id') or '未知会话'}」"
    lines = [
        f"⚠️ 草稿 #{draft.get('id')} 来自{label}：这是外部群/外部会话，飞书不允许应用以你的身份发消息，请手动复制草稿回复。",
        f"问题：{draft.get('question')}",
        "请手动复制以下内容回复：",
        str(draft.get("answer") or "").strip(),
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# shared send (reaction / command / autoSend)
# ---------------------------------------------------------------------------
def _external_block_result(cfg, store, doc, draft, audit, trigger):
    draft["external"] = True
    draft["blocked_reason"] = "external_chat"
    if draft.get("status") == "pending":
        draft["status"] = "manual"
        draft["manual_at"] = now_iso()
    store.save(doc)
    audit.append({
        "event": "external_blocked", "trigger": trigger, "auto_sent": False,
        "blocked_reason": "external_chat", **audit_fields(draft),
    })
    return {
        "ok": False, "blocked": True, "external": True, "error": "external_chat",
        "id": draft.get("id"), "draft": json.loads(json.dumps(draft, ensure_ascii=False)),
    }


def send_draft(cfg, store, draft_id=None, trigger="manual", auto_send=False):
    """Reply to the original message as the owner. Idempotent: sent drafts never resend."""
    audit = AuditLog(cfg["audit_log"])
    with store.locked() as doc:
        drafts = doc.setdefault("drafts", [])
        if draft_id:
            draft = find_draft(drafts, draft_id)
            if draft is None:
                return {"ok": False, "error": "not_found", "id": draft_id}
        else:
            draft = latest_pending(drafts)
            if draft is None:
                # Keep manual (external) drafts actionable for "回复/发" so the owner still
                # gets the manual-copy receipt instead of a bare "no pending".
                manuals = [
                    d for d in drafts
                    if isinstance(d, dict) and d.get("status") == "manual"
                ]
                manuals.sort(key=lambda d: str(d.get("created_at") or ""))
                draft = manuals[-1] if manuals else None
            if draft is None:
                return {"ok": False, "error": "no_pending"}
        if draft.get("status") == "sent":
            return {
                "ok": True, "already": True, "id": draft.get("id"),
                "sent_at": draft.get("sent_at"), "to": draft.get("sender"),
                "chat": draft.get("chat_name"),
            }
        if draft.get("status") == "cancelled":
            return {"ok": False, "error": "cancelled", "id": draft.get("id")}
        # External chats cannot be replied to as the owner (Feishu 230027 user_unauthorized).
        if draft.get("external") is None:
            resolved = lookup_chat_external(cfg, draft.get("chat_id"), draft.get("chat_type"))
            if resolved is not None:
                draft["external"] = resolved
        external = parse_bool(draft.get("external"), False)
        if external:
            if draft.get("status") not in ("pending", "manual"):
                return {"ok": False, "error": f"status={draft.get('status')}", "id": draft.get("id")}
            return _external_block_result(cfg, store, doc, draft, audit, trigger)
        if draft.get("status") != "pending":
            return {"ok": False, "error": f"status={draft.get('status')}", "id": draft.get("id")}
        answer = str(draft.get("answer") or "").strip()
        if not answer:
            return {"ok": False, "error": "empty_answer", "id": draft.get("id")}
        result = send_user_reply(str(draft.get("message_id") or ""), answer, f"dm-draft-{draft.get('id')}")
        if not result.get("ok"):
            err_text = str(result.get("error") or "")
            if "230027" in err_text or "user_unauthorized" in err_text.lower():
                return _external_block_result(cfg, store, doc, draft, audit, trigger)
            audit.append({
                "event": "send_failed", "trigger": trigger, "error": result.get("error"),
                "auto_sent": False, **audit_fields(draft),
            })
            return {"ok": False, "error": result.get("error") or "send_failed", "id": draft.get("id")}
        draft["status"] = "sent"
        draft["sent_at"] = now_iso()
        draft["send_mode"] = "auto" if auto_send else trigger
        draft["auto_sent"] = bool(auto_send)
        if result.get("message_id"):
            draft["reply_message_id"] = result["message_id"]
        store.save(doc)
        remaining = len([d for d in drafts if isinstance(d, dict) and d.get("status") == "pending"])
        result_out = {
            "ok": True, "id": draft.get("id"), "sent_at": draft.get("sent_at"),
            "to": draft.get("sender"), "chat": draft.get("chat_name"),
            "chat_id": draft.get("chat_id"), "remaining_pending": remaining,
            "auto_sent": bool(auto_send),
        }
        audit.append({
            "event": "sent", "trigger": trigger, "auto_sent": bool(auto_send),
            "send_mode": draft.get("send_mode"), **audit_fields(draft),
        })
        return result_out


def cancel_draft(store, draft_id):
    audit_payload = None
    with store.locked() as doc:
        drafts = doc.setdefault("drafts", [])
        draft = find_draft(drafts, draft_id)
        if draft is None:
            return {"ok": False, "error": "not_found"}
        if draft.get("status") == "sent":
            return {"ok": False, "error": "already_sent", "id": draft.get("id"), "sent_at": draft.get("sent_at")}
        if draft.get("status") == "cancelled":
            return {"ok": True, "already": True, "id": draft.get("id"), "status": "cancelled"}
        draft["status"] = "cancelled"
        draft["cancelled_at"] = now_iso()
        store.save(doc)
        audit_payload = {"event": "cancelled", "auto_sent": False, **audit_fields(draft)}
        result = {"ok": True, "id": draft.get("id"), "status": "cancelled"}
    if audit_payload:
        # audit path resolved by caller; kept out of the lock path.
        return result
    return result


def attach_notify(store, draft_id, notify_message_id):
    with store.locked() as doc:
        drafts = doc.setdefault("drafts", [])
        draft = find_draft(drafts, draft_id)
        if draft is None:
            return {"ok": False, "error": "not_found"}
        draft["notify_message_id"] = notify_message_id
        draft["notified_at"] = now_iso()
        store.save(doc)
        return {"ok": True, "id": draft.get("id"), "notify_message_id": notify_message_id}


# ---------------------------------------------------------------------------
# autoSend policy (evaluated in code, never by the model)
# ---------------------------------------------------------------------------
def normalize_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip().lower()


def evaluate_auto_send(cfg, draft, drafts, now=None):
    policy = cfg["auto_send"]
    reasons = []
    if parse_bool(draft.get("external"), False):
        reasons.append("external_chat")
    if not policy["enabled"]:
        reasons.append("autoSend disabled")
    confidence = str(draft.get("confidence") or "low").lower()
    if CONFIDENCE_RANK.get(confidence, 0) < CONFIDENCE_RANK.get(policy["min_confidence"], 3):
        reasons.append(f"confidence {confidence} < {policy['min_confidence']}")
    if parse_bool(draft.get("uncertain"), False):
        reasons.append("uncertain=true")
    if parse_bool(draft.get("sensitive"), False):
        reasons.append("sensitive=true")
    evidence = [str(x).strip() for x in (draft.get("evidence") or []) if str(x).strip()]
    if not evidence:
        reasons.append("evidence empty")
    answer = str(draft.get("answer") or "")
    for phrase in policy["uncertain_phrases"]:
        if phrase and phrase in answer:
            reasons.append(f"uncertain wording: {phrase}")
            break
    allowed = policy["allowed_chats"]
    if not allowed:
        reasons.append("allowedChats empty")
    elif str(draft.get("chat_id") or "") not in allowed:
        reasons.append("chat not in allowedChats")
    blob = f"{draft.get('question', '')}\n{answer}".lower()
    for keyword in policy["deny_keywords"]:
        if keyword and keyword.lower() in blob:
            reasons.append(f"deny keyword: {keyword}")
            break
    # Duplicate: already sent the same chat/question/answer.
    q = normalize_text(draft.get("question"))
    a = normalize_text(answer)
    for other in drafts:
        if not isinstance(other, dict) or other is draft:
            continue
        if other.get("status") != "sent":
            continue
        if str(other.get("chat_id")) != str(draft.get("chat_id")):
            continue
        if normalize_text(other.get("question")) == q and normalize_text(other.get("answer")) == a:
            reasons.append("duplicate of sent draft")
            break
    sent_last_hour = count_sent_last_hour(drafts, now)
    if sent_last_hour >= policy["max_per_hour"]:
        reasons.append(f"maxPerHour {policy['max_per_hour']} reached")
    eligible = not reasons
    return {
        "enabled": bool(policy["enabled"]),
        "eligible": eligible,
        "would_auto_send": bool(policy["enabled"] and eligible),
        "auto_send": bool(policy["enabled"] and eligible and not policy["dry_run"]),
        "dry_run": bool(policy["dry_run"]),
        "reasons": reasons,
        "sent_last_hour": sent_last_hour,
    }


# ---------------------------------------------------------------------------
# Orca QA
# ---------------------------------------------------------------------------
def _normalize_confidence(value):
    low = str(value or "").strip().lower()
    return low if low in CONFIDENCE_RANK else "low"


def _as_list(value):
    if isinstance(value, list):
        return [str(x).strip() for x in value if str(x).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def normalize_qa_result(payload, fallback_answer=""):
    """Accept the structured orca-qa payload; plain text falls back to low confidence."""
    if not isinstance(payload, dict) or not str(payload.get("answer") or "").strip():
        text = str(fallback_answer or "").strip()
        return {
            "ok": bool(text),
            "answer": text,
            "confidence": "low",
            "confidence_reason": "非结构化输出（按低置信处理）",
            "evidence": [],
            "uncertain": True,
            "sensitive": False,
            "relevant": True,
            "structured": False,
        }
    return {
        "ok": True,
        "answer": str(payload.get("answer") or "").strip(),
        "confidence": _normalize_confidence(payload.get("confidence")),
        "confidence_reason": str(payload.get("confidence_reason") or "").strip(),
        "evidence": _as_list(payload.get("evidence")),
        "uncertain": parse_bool(payload.get("uncertain"), False),
        "sensitive": parse_bool(payload.get("sensitive"), False),
        "relevant": parse_bool(payload.get("relevant"), True),
        "structured": bool(payload.get("structured", True)),
    }


def _python_executable():
    return shutil.which("python3") or sys.executable or "python3"


def resolve_qa_argv(cfg):
    """Return (argv_prefix, error). Custom orcaQaCommand wins; otherwise built-in script."""
    command = str(cfg.get("orca_qa_command") or "").strip()
    if command:
        try:
            argv = shlex.split(os.path.expanduser(command))
        except Exception as exc:
            return [], f"invalid orcaQaCommand: {exc}"
        if not argv:
            return [], "empty orcaQaCommand"
        return [os.path.expanduser(argv[0])] + argv[1:], ""
    script = str(cfg.get("orca_qa_script") or "").strip()
    if not script:
        return [], "未配置 orcaQaCommand，且未提供插件内置 bridge/orca_qa.py（FEISHU_QA_SCRIPT）"
    script = expand_home(script)
    if not os.path.isfile(script):
        return [], f"内置 orca_qa.py 不存在：{script}"
    return [_python_executable(), script], ""


def run_qa(cfg, msg):
    argv, error = resolve_qa_argv(cfg)
    if error:
        return {"ok": False, "error": error, "answer": ""}
    source = msg.get("source") or ("群：" + msg.get("chat_name", "") if msg.get("chat_type") == "group" else "私聊")
    args = argv + [
        "--question", str(msg.get("content") or ""),
        "--asker", str(msg.get("sender") or ""),
        "--source", source,
        "--timeout", str(cfg["qa_timeout"]),
        "--json",
    ]
    env = dict(os.environ)
    if cfg.get("home"):
        env["FEISHU_BOT_HOME"] = str(cfg["home"])
    qa_cfg = cfg.get("qa") or {}
    for env_key, field in (
        ("FEISHU_QA_DOCS_ROOT", "docs_root"),
        ("FEISHU_QA_KB_SEARCH_COMMAND", "kb_search_command"),
        ("FEISHU_QA_INSTRUCTION", "instruction"),
        ("FEISHU_QA_PROMPT_FILE", "prompt_file"),
        ("FEISHU_QA_DOMAIN", "domain"),
        ("FEISHU_QA_EXAMPLE", "example"),
    ):
        value = qa_cfg.get(field)
        if value:
            env[env_key] = value
    try:
        proc = subprocess.run(
            [str(x) for x in args], capture_output=True, text=True,
            timeout=cfg["qa_timeout"] + 30, env=env,
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)[:300], "answer": ""}
    doc = parse_json_output(proc.stdout)
    if proc.returncode != 0 or not doc.get("ok"):
        err = (proc.stderr or proc.stdout or "").strip()[:300] or f"rc={proc.returncode}"
        if doc.get("answer"):
            result = normalize_qa_result(doc)
            return result
        return {"ok": False, "error": err, "answer": ""}
    return normalize_qa_result(doc, fallback_answer=proc.stdout)


# ---------------------------------------------------------------------------
# personal message watch
# ---------------------------------------------------------------------------
def clean_text(msg, owner_open_id=""):
    content = msg.get("content") or ""
    msg_type = msg.get("msg_type") or "text"
    if msg_type == "text":
        try:
            doc = json.loads(content)
            content = doc.get("text", content) if isinstance(doc, dict) else content
        except Exception:
            pass
        content = html.unescape(re.sub(r"<[^>]+>", "", content))
        for mention in (msg.get("mentions") or []):
            if not isinstance(mention, dict):
                continue
            mid = mention.get("id")
            if isinstance(mid, dict):
                mid = mid.get("open_id") or mid.get("id")
            key = mention.get("key") or ""
            if owner_open_id and mid == owner_open_id and key:
                content = content.replace(key, "")
        content = re.sub(r"@_user_\d+", "", content)
        return re.sub(r"\s+", " ", content).strip()
    if msg_type == "post":
        content = html.unescape(re.sub(r"<[^>]+>", " ", content))
        return re.sub(r"\s+", " ", content).strip()
    return f"[{msg_type}]"


def mentions_owner(msg, owner_open_id):
    if not owner_open_id:
        return False
    for mention in (msg.get("mentions") or []):
        if not isinstance(mention, dict):
            continue
        mid = mention.get("id")
        if isinstance(mid, dict):
            mid = mid.get("open_id") or mid.get("id")
        if mid == owner_open_id:
            return True
    return False


def is_system_question_candidate(text, keywords):
    candidate = (text or "").strip()
    if len(candidate) < 4:
        return False
    low = candidate.lower()
    if not any(str(k).lower() in low for k in keywords if k):
        return False
    if "?" in low or "？" in low:
        return True
    return any(marker in low for marker in QUESTION_MARKERS)


def is_group_system_candidate(text, keywords):
    """Group @owner messages pass to QA on any system keyword, even short phrases like 'teleops系统架构'."""
    candidate = (text or "").strip()
    if not candidate:
        return False
    low = candidate.lower()
    return any(str(k).lower() in low for k in keywords if k)


def _record_skip(state, audit, log, msg, reason, detail="", would_draft=False):
    record = {
        "ts": now_iso(),
        "message_id": msg.get("message_id") or "",
        "chat_type": msg.get("chat_type") or "",
        "chat_id": msg.get("chat_id") or "",
        "chat_name": msg.get("chat_name") or "",
        "sender": msg.get("sender") or "",
        "sender_id": msg.get("sender_id") or "",
        "question": str(msg.get("content") or "")[:200],
        "reason": reason,
        "detail": str(detail or "")[:300],
        "would_draft": bool(would_draft),
    }
    if state is not None:
        state.note_skip(record)
    if audit is not None:
        audit.append({"event": "skipped", "auto_sent": False, **record})
    if log is not None:
        log(
            f"personal watch skipped msg={record['message_id']} reason={reason} "
            f"would_draft={int(bool(would_draft))} sender={record['sender']}({record['sender_id']}) "
            f"chat={record['chat_type']}/{record['chat_id']} detail={record['detail'][:120]} "
            f"q={record['question'][:80]}"
        )
    return record


def _lark_json(args, timeout=40):
    p = run_lark(args, timeout=timeout)
    return parse_json_output(p.stdout)


def list_watch_chats(cfg):
    pw = cfg["personal_watch"]
    owner = cfg["owner_open_id"]
    skip = {owner, *[x for x in pw["skip_peer_ids"] if x]}
    jobs = []
    if pw["watch_p2p"]:
        try:
            doc = _lark_json([
                "im", "+chat-list", "--as", "user", "--types=p2p", "--page-size", "50",
                "--sort", "active_time", "--json",
            ])
            chats = ((doc.get("data") or {}).get("chats") or [])
            picked = []
            for chat in chats:
                if chat.get("chat_mode") != "p2p":
                    continue
                if chat.get("chat_status", "normal") != "normal":
                    continue
                if chat.get("p2p_target_type") != "user":
                    continue
                if chat.get("p2p_target_id") in skip:
                    continue
                picked.append(chat)
            jobs.extend(("p2p", chat) for chat in picked[: pw["max_chats"]])
        except Exception:
            pass
    if pw["watch_groups"]:
        try:
            doc = _lark_json([
                "im", "+chat-list", "--as", "user", "--types=group", "--page-size", "30",
                "--sort", "active_time", "--json",
            ])
            chats = ((doc.get("data") or {}).get("chats") or [])
            picked = [
                chat for chat in chats
                if chat.get("chat_mode") == "group" and chat.get("chat_status", "normal") == "normal"
            ]
            jobs.extend(("group", chat) for chat in picked[: pw["max_chats"]])
        except Exception:
            pass
    return jobs


def scan_messages(cfg, watermark, seen):
    owner = cfg["owner_open_id"]
    jobs = list_watch_chats(cfg)
    if not jobs:
        return [], 0

    def fetch(job):
        kind, chat = job
        chat_id = chat.get("chat_id")
        try:
            doc = _lark_json([
                "im", "+chat-messages-list", "--as", "user", "--chat-id", chat_id,
                "--order", "desc", "--page-size", "20", "--no-reactions", "--json",
            ])
            return kind, chat, ((doc.get("data") or {}).get("messages") or [])
        except Exception:
            return kind, chat, []

    found = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(fetch, jobs))
    for kind, chat, messages in results:
        chat_id = chat.get("chat_id")
        for msg in messages:
            create_time = str(msg.get("create_time") or "")
            if create_time < watermark:
                break
            message_id = msg.get("message_id")
            if not message_id or message_id in seen or msg.get("deleted"):
                continue
            sender = msg.get("sender") or {}
            sender_type = sender.get("sender_type") or sender.get("type")
            if sender_type != "user" or sender.get("id") == owner:
                continue
            if kind == "group" and not mentions_owner(msg, owner):
                continue
            text = clean_text(msg, owner)
            if not text:
                continue
            found.append({
                "chat_type": kind,
                "chat_id": chat_id,
                "chat_name": chat.get("name") or "",
                "external": parse_bool(chat.get("external"), False),
                "sender": sender.get("name") or "",
                "sender_id": sender.get("id") or "",
                "create_time": create_time,
                "message_id": message_id,
                "content": text[:1500],
                "link": msg.get("message_app_link") or "",
            })
    found.sort(key=lambda x: x.get("create_time") or "")
    return found, len(results)


def load_cursor(cfg):
    doc = load_json_file(cfg["cursor_file"], {})
    if not isinstance(doc, dict) or not doc.get("watermark"):
        return None
    doc.setdefault("seen_ids", [])
    return doc


def save_cursor(cfg, doc):
    save_json_atomic(cfg["cursor_file"], doc)


def build_draft_from_qa(cfg, msg, qa_result):
    answer = str(qa_result.get("answer") or "").strip()
    if not qa_result.get("ok"):
        reason = str(qa_result.get("error") or "未知错误")
        answer = f"（值班查询失败：{reason}，需人工确认）"
        qa_result = {
            "ok": False,
            "answer": answer,
            "confidence": "low",
            "confidence_reason": "orca-qa 失败/超时",
            "evidence": [],
            "uncertain": True,
            "sensitive": False,
            "relevant": True,
            "structured": False,
        }
    source = "群：" + (msg.get("chat_name") or "") if msg.get("chat_type") == "group" else "私聊"
    return {
        "chat_type": msg.get("chat_type") or "p2p",
        "chat_id": msg.get("chat_id") or "",
        "chat_name": msg.get("chat_name") or "",
        "external": parse_bool(msg.get("external"), False),
        "sender": msg.get("sender") or "",
        "sender_id": msg.get("sender_id") or "",
        "message_id": msg.get("message_id") or "",
        "question": msg.get("content") or "",
        "answer": answer,
        "source": source,
        "link": msg.get("link") or "",
        "create_time": msg.get("create_time") or "",
        "status": "pending",
        "created_at": now_iso(),
        "confidence": qa_result.get("confidence") or "low",
        "confidence_reason": qa_result.get("confidence_reason") or "",
        "evidence": qa_result.get("evidence") or [],
        "uncertain": bool(qa_result.get("uncertain")),
        "sensitive": bool(qa_result.get("sensitive")),
        "relevant": bool(qa_result.get("relevant", True)),
        "auto_sent": False,
        "would_auto_send": False,
        "decision_reasons": [],
        "notify_message_id": None,
    }


def format_draft_notification(draft, decision=None):
    external = parse_bool(draft.get("external"), False)
    lines = [
        f"📩 系统问题草稿 #{draft.get('id')}",
        f"来源：{draft.get('source') or ('群：' + draft.get('chat_name', '') if draft.get('chat_type') == 'group' else '私聊')}"
        + ("（外部）" if external else ""),
        f"来自：{draft.get('sender')}（{draft.get('create_time') or draft.get('created_at')}）",
    ]
    if external:
        lines.append("⚠️ 外部群/外部会话：飞书不允许应用以你的身份发消息，只能手动复制草稿回复。")
    lines.extend([
        f"问题：{draft.get('question')}",
        "建议回复：",
        str(draft.get("answer") or ""),
    ])
    if draft.get("evidence"):
        lines.append("依据：" + "；".join(draft.get("evidence") or []))
    lines.append(
        f"置信度：{draft.get('confidence') or 'low'}"
        + (f"（{draft.get('confidence_reason')}）" if draft.get("confidence_reason") else "")
    )
    if decision and decision.get("enabled"):
        if decision.get("would_auto_send") and decision.get("dry_run"):
            lines.append("autoSend：dryRun 观察模式，判定「会」自动发送（本次未发，需你确认）。")
        elif decision.get("reasons"):
            lines.append("autoSend：未自动发送（" + "；".join(decision.get("reasons") or [])[:300] + "）")
    lines.append("")
    if external:
        lines.append("👉 点 👍 / reaction 或回复「回复」「发 <id>」不会以你的身份发送，会提示你手动复制草稿回复；「取消 <id>」作废。")
    else:
        lines.append("👉 给这条消息点 👍 / ✅ reaction，我就以你的身份发给对方；也可以回复「回复」或「发 <id>」；「取消 <id>」作废。")
        lines.append(f"回复「信任 {draft.get('id')}」以后这个会话可自动发高置信答案。")
    return "\n".join(lines)


def format_auto_send_receipt(draft, decision=None):
    answer = str(draft.get("answer") or "").strip()
    if len(answer) > 240:
        answer = answer[:240] + "…"
    lines = [
        f"✅ autoSend 已用你的身份回复 {draft.get('sender')}（{draft.get('source')}）",
        f"草稿：#{draft.get('id')}",
        f"问题：{draft.get('question')}",
        f"答复要点：{answer}",
    ]
    if draft.get("evidence"):
        lines.append("依据：" + "；".join(draft.get("evidence") or []))
    lines.append(
        f"confidence：{draft.get('confidence')}"
        + (f"（{draft.get('confidence_reason')}）" if draft.get("confidence_reason") else "")
    )
    if decision and not decision.get("eligible"):
        lines.append("（未命中 autoSend 条件：" + "；".join(decision.get("reasons") or []) + "）")
    return "\n".join(lines)


def notify_draft(cfg, store, draft, decision=None):
    owner_chat = cfg.get("owner_chat_id")
    text = format_draft_notification(draft, decision)
    idem = f"feishu-dm-draft-{draft.get('message_id')}"[:50]
    result = send_bot_markdown(owner_chat, text, idempotency_key=idem)
    notify_id = result.get("message_id") or ""
    if not notify_id and result.get("ok") and owner_chat:
        notify_id = find_notify_message_id(owner_chat, draft.get("id"))
    if notify_id:
        attach_notify(store, draft.get("id"), notify_id)
        draft["notify_message_id"] = notify_id
    if not result.get("ok"):
        return {"ok": False, "error": result.get("error") or "notify_failed", "notify_message_id": notify_id}
    return {"ok": True, "notify_message_id": notify_id}


def process_new_message(cfg, store, state, audit, msg, log=None):
    """Classify one new message, run QA if relevant, create draft and maybe auto-send."""
    pw = cfg["personal_watch"]
    text = msg.get("content") or ""
    is_group = (msg.get("chat_type") or "") == "group"
    if is_group:
        candidate = is_group_system_candidate(text, pw["system_keywords"])
        filter_detail = "group_no_system_keyword"
    else:
        candidate = is_system_question_candidate(text, pw["system_keywords"])
        filter_detail = "p2p_no_keyword_or_question_marker"
    if not candidate:
        _record_skip(state, audit, log, msg, "coarse_filter", filter_detail)
        return {"action": "skipped", "reason": "coarse_filter", "detail": filter_detail}
    qa_result = run_qa(cfg, msg)
    if qa_result.get("ok") and not qa_result.get("relevant", True):
        detail = (
            f"confidence={qa_result.get('confidence')} "
            f"reason={qa_result.get('confidence_reason')} "
            f"answer={str(qa_result.get('answer') or '')[:160]}"
        )
        _record_skip(state, audit, log, msg, "qa_not_relevant", detail, would_draft=True)
        return {"action": "skipped", "reason": "qa_not_relevant", "would_draft": True}
    draft_data = build_draft_from_qa(cfg, msg, qa_result)
    with store.locked() as doc:
        drafts = doc.setdefault("drafts", [])
        if any(isinstance(d, dict) and d.get("message_id") == draft_data["message_id"] for d in drafts):
            return {"action": "skipped", "reason": "duplicate_message"}
        draft_data["id"] = new_draft_id(drafts, draft_data["message_id"])
        drafts.append(draft_data)
        store.save(doc)
        decision = evaluate_auto_send(cfg, draft_data, drafts)
        draft_data["would_auto_send"] = decision["would_auto_send"]
        draft_data["decision_reasons"] = decision["reasons"]
        draft_data["auto_send_dry_run"] = decision["dry_run"]
        store.save(doc)
    state.increment_watch("draftsCreated")
    audit.append({
        "event": "draft_created",
        "would_auto_send": decision["would_auto_send"],
        "auto_send": decision["auto_send"],
        "dry_run": decision["dry_run"],
        "reasons": decision["reasons"],
        **audit_fields(draft_data),
    })
    if decision["auto_send"]:
        result = send_draft(cfg, store, draft_data["id"], trigger="auto", auto_send=True)
        latest = find_draft(store.snapshot().get("drafts", []), draft_data["id"]) or draft_data
        if result.get("ok"):
            audit.append({
                "event": "auto_sent", "trigger": "auto", "auto_sent": True,
                "reasons": decision["reasons"], **audit_fields(latest),
            })
            state.increment_watch("autoSent")
            receipt = format_auto_send_receipt(latest, decision)
            send_bot_markdown(
                cfg.get("owner_chat_id"), receipt,
                idempotency_key=f"feishu-autosend-receipt-{draft_data.get('id')}",
            )
            return {"action": "auto_sent", "id": draft_data.get("id"), "external": bool(draft_data.get("external"))}
        decision["reasons"] = decision["reasons"] + [f"auto send failed: {result.get('error')}"]
        decision["would_auto_send"] = False
        decision["auto_send"] = False
        audit.append({
            "event": "auto_send_failed", "trigger": "auto", "auto_sent": False,
            "error": result.get("error"), "reasons": decision["reasons"],
            **audit_fields(latest),
        })
    notify = notify_draft(cfg, store, draft_data, decision)
    audit.append({
        "event": "notified", "notify_ok": bool(notify.get("ok")),
        "notify_message_id": notify.get("notify_message_id"),
        "would_auto_send": decision["would_auto_send"],
        "auto_send": decision["auto_send"],
        "dry_run": decision["dry_run"],
        "reasons": decision["reasons"],
        **audit_fields(draft_data),
    })
    return {
        "action": "notified", "id": draft_data.get("id"), "notify_ok": bool(notify.get("ok")),
        "external": bool(draft_data.get("external")),
    }


def st(state, key):
    try:
        value = state.data.get("personalWatch", {}).get(key, 0)
        return int(value or 0)
    except Exception:
        return 0


# ---------------------------------------------------------------------------
# reaction events
# ---------------------------------------------------------------------------
def parse_reaction_event(evt):
    outer = evt if isinstance(evt, dict) else {}
    data = outer.get("event") if isinstance(outer.get("event"), dict) else outer
    message_id = str(data.get("message_id") or data.get("messageId") or "").strip()
    reaction = data.get("reaction_type")
    if isinstance(reaction, dict):
        emoji = reaction.get("emoji_type") or reaction.get("type") or ""
    else:
        emoji = reaction or data.get("emoji_type") or data.get("emoji") or ""
    user = data.get("user_id")
    if isinstance(user, dict):
        open_id = user.get("open_id") or user.get("user_id") or ""
    else:
        open_id = data.get("operator_id") or data.get("open_id") or ""
    operator_type = str(data.get("operator_type") or "").strip().lower()
    return {
        "message_id": message_id,
        "emoji": str(emoji or "").strip().upper(),
        "open_id": str(open_id or "").strip(),
        "operator_type": operator_type,
    }


def handle_reaction_event(cfg, store, audit, evt, log=None):
    fields = parse_reaction_event(evt)
    owner = cfg.get("owner_open_id")
    if not owner or fields["open_id"] != owner:
        return {"action": "ignored", "reason": "not owner"}
    if fields["operator_type"] and fields["operator_type"] != "user":
        return {"action": "ignored", "reason": "not user operator"}
    if fields["emoji"] not in cfg["reaction_emojis"]:
        return {"action": "ignored", "reason": "emoji not allowed"}
    if not fields["message_id"]:
        return {"action": "ignored", "reason": "missing message_id"}
    snapshot = store.snapshot()
    target = None
    for draft in snapshot.get("drafts", []):
        if not isinstance(draft, dict):
            continue
        if draft.get("notify_message_id") != fields["message_id"]:
            continue
        if draft.get("status") not in ("pending", "manual"):
            continue
        target = draft
        break
    if target is None:
        return {"action": "ignored", "reason": "no pending draft for message"}
    result = send_draft(cfg, store, target.get("id"), trigger="reaction", auto_send=False)
    if result.get("already"):
        return {"action": "ignored", "reason": "already sent", "id": target.get("id")}
    if result.get("blocked"):
        receipt = format_external_block_receipt(result.get("draft") or target)
        send_bot_markdown(
            cfg.get("owner_chat_id"), receipt,
            idempotency_key=f"feishu-external-receipt-{target.get('id')}-{int(time.time())}",
        )
        if log:
            log(f"reaction blocked external draft={target.get('id')} chat={target.get('chat_id')}")
        return {"action": "blocked", "id": target.get("id"), "reason": "external_chat"}
    if result.get("ok"):
        receipt = f"✅ 收到你的 reaction，已用你的身份回复 {result.get('to', '')}（{result.get('chat', '')}，草稿 #{result.get('id')}）。"
        send_bot_markdown(cfg.get("owner_chat_id"), receipt,
                          idempotency_key=f"feishu-reaction-receipt-{result.get('id')}")
        return {"action": "sent", "id": result.get("id")}
    receipt = f"⚠️ 草稿 #{target.get('id')} 发送失败：{result.get('error') or '未知错误'}"
    send_bot_markdown(cfg.get("owner_chat_id"), receipt,
                      idempotency_key=f"feishu-reaction-fail-{target.get('id')}-{int(time.time())}")
    if log:
        log(f"reaction send failed draft={target.get('id')}: {result.get('error')}")
    return {"action": "failed", "id": target.get("id"), "error": result.get("error")}


# ---------------------------------------------------------------------------
# owner bot commands (intercepted before the sorter queue)
# ---------------------------------------------------------------------------
def parse_bot_command(text):
    raw = (text or "").strip()
    raw = re.sub(r"[。.!！~～]+$", "", raw).strip()
    if not raw:
        return None
    low = raw.lower()
    if low in LIST_COMMANDS:
        return ("list", None)
    if low in WHITELIST_COMMANDS:
        return ("whitelist", None)
    if low in AUTO_ON_COMMANDS:
        return ("auto_on", None)
    if low in AUTO_OFF_COMMANDS:
        return ("auto_off", None)
    if low in SEND_LATEST_COMMANDS:
        return ("send_latest", None)
    match = SEND_ID_RE.match(raw)
    if match:
        return ("send", match.group(1))
    match = CANCEL_RE.match(raw)
    if match:
        return ("cancel", match.group(1))
    match = SHOW_RE.match(raw)
    if match:
        return ("show", match.group(1))
    match = TRUST_RE.match(raw)
    if match:
        return ("trust", match.group(1))
    match = DISTRUST_RE.match(raw)
    if match:
        return ("distrust", match.group(1).strip())
    return None


def _reply_command(cfg, chat_id, text, message_id):
    target = chat_id or cfg.get("owner_chat_id")
    send_bot_markdown(target, text, idempotency_key=f"feishu-cmd-{message_id}"[:50])


def _draft_brief(draft):
    kind = "群" if draft.get("chat_type") == "group" else "私聊"
    name = draft.get("chat_name") or draft.get("chat_id") or ""
    ext = " · 外部" if parse_bool(draft.get("external"), False) else ""
    return f"#{draft.get('id')} | {kind}{ext} | {name} | {draft.get('sender')} | {str(draft.get('question') or '')[:60]}"


def draft_chat_label(draft):
    """Human-readable label for a draft's source chat (group name or 私聊：某人)."""
    if draft.get("chat_type") == "group":
        return str(draft.get("chat_name") or draft.get("chat_id") or "未知群")
    name = draft.get("sender") or draft.get("chat_name") or draft.get("chat_id") or "未知"
    return f"私聊：{name}"


def chat_label_for_id(drafts, chat_id):
    for draft in reversed(drafts):
        if isinstance(draft, dict) and str(draft.get("chat_id") or "") == str(chat_id):
            return draft_chat_label(draft)
    return str(chat_id)


def find_chat_by_target(drafts, target):
    """Resolve a draft id, chat_id or chat/group name to a draft (latest match)."""
    needle = str(target or "").strip().lstrip("#")
    if not needle:
        return None
    draft = find_draft(drafts, needle)
    if draft is not None:
        return draft
    for item in reversed(drafts):
        if isinstance(item, dict) and str(item.get("chat_id") or "") == needle:
            return item
    low = needle.lower()
    for item in reversed(drafts):
        if not isinstance(item, dict):
            continue
        name = str(item.get("chat_name") or "").strip()
        if name and name.lower() == low:
            return item
    return None


def _allowed_chat_ids(cfg):
    policy = cfg["auto_send"]
    ids = []
    for chat_id in policy.get("allowed_chats") or []:
        value = str(chat_id or "").strip()
        if value and value not in ids:
            ids.append(value)
    return ids


def _persist_and_publish_auto_send(cfg, state, audit, event, extra=None):
    saved = persist_auto_send_config(cfg)
    publish_auto_send_state(cfg, state)
    policy = cfg["auto_send"]
    payload = {
        "event": event,
        "trigger": "command",
        "auto_sent": False,
        "enabled": bool(policy["enabled"]),
        "dry_run": bool(policy["dry_run"]),
        "allowed_chats": list(policy["allowed_chats"]),
        "config_saved": bool(saved),
    }
    if extra:
        payload.update(extra)
    audit.append(payload)
    return saved


def handle_bot_command(cfg, store, audit, text, chat_id, message_id, state=None):
    """Return True when the message was an owner command and was handled here."""
    parsed = parse_bot_command(text)
    if parsed is None:
        return False
    command, arg = parsed
    if command == "trust":
        snapshot = store.snapshot()
        drafts = snapshot.get("drafts", [])
        draft = find_draft(drafts, arg)
        if draft is None:
            reply = f"没有草稿 #{arg}，可回复「草稿」查看待发草稿。"
        else:
            target_chat = str(draft.get("chat_id") or "").strip()
            if parse_bool(draft.get("external"), False):
                reply = (
                    f"草稿 #{arg} 来自外部群/外部会话「{draft.get('chat_name') or draft.get('sender') or target_chat}」"
                    "：飞书不允许应用以你的身份发消息，不能加入自动发送白名单，只能手动复制草稿回复。"
                )
            elif not target_chat:
                reply = f"草稿 #{arg} 没有会话 chat_id，无法加入白名单。"
            else:
                policy = cfg["auto_send"]
                label = draft_chat_label(draft)
                allowed = _allowed_chat_ids(cfg)
                added = target_chat not in allowed
                if added:
                    allowed.append(target_chat)
                policy["allowed_chats"] = allowed
                if added:
                    _persist_and_publish_auto_send(
                        cfg, state, audit, "auto_send_trust",
                        {"chat_id": target_chat, "chat_label": label, "draft_id": draft.get("id")},
                    )
                dry = "true" if policy.get("dry_run") else "false"
                reply = f"已信任 {label}，以后这里的高置信系统问题可自动发（当前 autoSend dryRun={dry}）"
                if not added:
                    reply += "（该会话已在白名单中）"
                if policy.get("dry_run"):
                    reply += "。回复「开启自动发送」可关闭 dryRun 并开始自动发送。"
                elif not policy.get("enabled"):
                    reply += "。autoSend.enabled=false，回复「开启自动发送」启用。"
                else:
                    reply += "。"
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "distrust":
        snapshot = store.snapshot()
        drafts = snapshot.get("drafts", [])
        target = str(arg or "").strip().lstrip("#")
        draft = find_chat_by_target(drafts, target)
        policy = cfg["auto_send"]
        allowed = _allowed_chat_ids(cfg)
        candidates = []
        if draft is not None and draft.get("chat_id"):
            candidates.append(str(draft.get("chat_id")))
        if target in allowed and target not in candidates:
            candidates.append(target)
        removed = [cid for cid in candidates if cid in allowed]
        if not removed:
            reply = f"白名单里没有「{target}」（可用「白名单」查看当前白名单）。"
        else:
            for cid in removed:
                allowed.remove(cid)
            policy["allowed_chats"] = allowed
            _persist_and_publish_auto_send(
                cfg, state, audit, "auto_send_distrust",
                {"chat_ids": removed, "target": target},
            )
            labels = []
            for cid in removed:
                label = chat_label_for_id(drafts, cid)
                labels.append(f"{label}（{cid}）" if label != cid else cid)
            reply = "已取消信任 " + "、".join(labels)
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "whitelist":
        snapshot = store.snapshot()
        drafts = snapshot.get("drafts", [])
        policy = cfg["auto_send"]
        allowed = _allowed_chat_ids(cfg)
        policy["allowed_chats"] = allowed
        lines = [
            "autoSend："
            f"enabled={'true' if policy.get('enabled') else 'false'} · "
            f"dryRun={'true' if policy.get('dry_run') else 'false'} · "
            f"minConfidence={policy.get('min_confidence')} · "
            f"maxPerHour={policy.get('max_per_hour')}"
        ]
        if not allowed:
            lines.append("白名单：空（不允许自动发送）")
            lines.append("回复「信任 <草稿号>」把草稿来源会话加入白名单。")
        else:
            lines.append(f"白名单（{len(allowed)}）：")
            for cid in allowed:
                label = chat_label_for_id(drafts, cid)
                lines.append(f"- {label}（{cid}）" if label != cid else f"- {cid}")
        _reply_command(cfg, chat_id, "\n".join(lines), message_id)
        return True
    if command == "auto_on":
        policy = cfg["auto_send"]
        allowed = _allowed_chat_ids(cfg)
        policy["allowed_chats"] = allowed
        if not allowed:
            reply = "白名单为空，先回复「信任 <草稿号>」把会话加入白名单，再开启自动发送。"
        else:
            policy["enabled"] = True
            policy["dry_run"] = False
            _persist_and_publish_auto_send(cfg, state, audit, "auto_send_on")
            reply = (
                "已开启自动发送（autoSend.enabled=true，dryRun=false；"
                f"白名单 {len(allowed)} 个会话）。"
            )
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "auto_off":
        policy = cfg["auto_send"]
        policy["enabled"] = False
        policy["dry_run"] = True
        _persist_and_publish_auto_send(cfg, state, audit, "auto_send_off")
        reply = "已关闭自动发送（autoSend.enabled=false，dryRun=true；草稿仍会通知你手动确认）。"
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "list":
        snapshot = store.snapshot()
        pending = pending_drafts(snapshot.get("drafts", []))
        if not pending:
            _reply_command(cfg, chat_id, "没有待发草稿", message_id)
        else:
            lines = [f"待发草稿 {len(pending)} 条："] + [_draft_brief(d) for d in reversed(pending)]
            _reply_command(cfg, chat_id, "\n".join(lines), message_id)
        return True
    if command == "show":
        snapshot = store.snapshot()
        draft = find_draft(snapshot.get("drafts", []), arg)
        if draft is None:
            _reply_command(cfg, chat_id, f"没有草稿 #{arg}", message_id)
        else:
            lines = [
                f"草稿 #{draft.get('id')}（{draft.get('status')}）",
                f"来源：{draft.get('source') or draft.get('chat_name')}"
                + ("（外部）" if parse_bool(draft.get("external"), False) else ""),
                f"来自：{draft.get('sender')}",
                f"问题：{draft.get('question')}",
                "建议回复：",
                str(draft.get("answer") or ""),
            ]
            if draft.get("evidence"):
                lines.append("依据：" + "；".join(draft.get("evidence") or []))
            lines.append(
                f"confidence：{draft.get('confidence') or 'low'} · uncertain={bool(draft.get('uncertain'))} · sensitive={bool(draft.get('sensitive'))}"
            )
            _reply_command(cfg, chat_id, "\n".join(lines), message_id)
        return True
    if command == "cancel":
        result = cancel_draft(store, arg)
        if result.get("ok"):
            if result.get("already"):
                reply = f"草稿 #{arg} 已经是取消状态"
            else:
                reply = f"已取消草稿 #{arg}"
            audit.append({"event": "cancelled", "id": arg, "auto_sent": False, "trigger": "command"})
        elif result.get("error") == "already_sent":
            reply = f"草稿 #{arg} 已经发送，不能取消"
        else:
            reply = f"没有草稿 #{arg}"
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "send":
        result = send_draft(cfg, store, arg, trigger="command")
        if result.get("ok"):
            if result.get("already"):
                reply = f"草稿 #{arg} 已经发过了（{result.get('sent_at')}）"
            else:
                reply = f"✅ 已用你的身份发给 {result.get('to')}（草稿 #{result.get('id')}）"
                remaining = int(result.get("remaining_pending") or 0)
                if remaining > 0:
                    reply += f"\n还有 {remaining} 条待发，回复「草稿」查看。"
        elif result.get("blocked"):
            reply = format_external_block_receipt(result.get("draft"))
        elif result.get("error") == "not_found":
            reply = f"没有草稿 #{arg}"
        elif result.get("error") == "cancelled":
            reply = f"草稿 #{arg} 已取消"
        else:
            reply = f"⚠️ 草稿 #{arg} 发送失败：{result.get('error') or '未知错误'}"
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    if command == "send_latest":
        result = send_draft(cfg, store, None, trigger="command")
        if result.get("ok"):
            if result.get("already"):
                reply = f"草稿 #{result.get('id')} 已经发过了"
            else:
                reply = f"✅ 已用你的身份发给 {result.get('to')}（草稿 #{result.get('id')}）"
                remaining = int(result.get("remaining_pending") or 0)
                if remaining > 0:
                    pending = pending_drafts(store.snapshot().get("drafts", []))
                    ids = ", ".join(f"#{d.get('id')}" for d in pending)
                    reply += f"\n还有 {remaining} 条待发：{ids}。可回复「发 <id>」指定，或「草稿」查看。"
        elif result.get("blocked"):
            reply = format_external_block_receipt(result.get("draft"))
        elif result.get("error") == "no_pending":
            reply = "没有待发草稿"
        else:
            reply = f"⚠️ 发送失败：{result.get('error') or '未知错误'}"
        _reply_command(cfg, chat_id, reply, message_id)
        return True
    return False


# ---------------------------------------------------------------------------
# watch loop
# ---------------------------------------------------------------------------
def _ensure_cursor(cfg, state, log):
    cursor = load_cursor(cfg)
    if cursor is not None:
        return cursor
    cursor = {
        "watermark": now_minute(),
        "seen_ids": [],
        "initialized_at": now_minute(),
        "last_poll_at": None,
    }
    save_cursor(cfg, cursor)
    state.update_watch(initialized=True, watermark=cursor["watermark"], stateFile=cfg["cursor_file"])
    if log:
        log(f"personal watch initialized at {cursor['watermark']} (no history)")
    return cursor


def watch_once(cfg, store, state, audit, log=None):
    cursor = _ensure_cursor(cfg, state, log)
    watermark = str(cursor.get("watermark") or now_minute())
    seen = set(cursor.get("seen_ids") or [])
    scan_start = now_minute()
    new_messages, scanned_chats = scan_messages(cfg, watermark, seen)
    state.update_watch(
        enabled=True,
        stateFile=cfg["cursor_file"],
        watermark=watermark,
        lastScanAt=now_iso(),
        lastScanMs=now_ms(),
        scannedChats=scanned_chats,
        newMessages=len(new_messages),
        lastError=None,
    )
    handled = 0
    for msg in new_messages:
        message_id = msg.get("message_id")
        if message_id:
            seen.add(message_id)
        try:
            outcome = process_new_message(cfg, store, state, audit, msg, log=log)
            if outcome.get("action") in ("notified", "auto_sent"):
                handled += 1
                if log:
                    log(
                        f"personal watch {outcome.get('action')} draft={outcome.get('id')} "
                        f"msg={message_id} external={int(bool(outcome.get('external')))}"
                    )
        except Exception as exc:
            state.record_error(f"personal watch message {message_id}: {exc}")
            if log:
                log(f"personal watch message {message_id} failed: {exc}")
    cursor["watermark"] = scan_start
    cursor["seen_ids"] = list(seen)[-1000:]
    cursor["last_poll_at"] = now_minute()
    save_cursor(cfg, cursor)
    state.update_watch(watermark=scan_start, lastScanAt=now_iso(), lastScanMs=now_ms())
    return {"new": len(new_messages), "handled": handled, "chats": scanned_chats}


def watch_loop(cfg, store, state, audit, log=None, stop_event=None):
    pw = cfg["personal_watch"]

    def publish_config(doc):
        doc["personalWatch"]["enabled"] = bool(pw["enabled"])
        doc["personalWatch"]["stateFile"] = cfg["cursor_file"]
        doc["autoSend"] = auto_send_state_view(cfg)

    state.update(publish_config)
    if not pw["enabled"]:
        if log:
            log("personal watch disabled (personalWatch.enabled=false)")
        return
    if log:
        log(
            f"personal watch enabled poll={pw['poll_seconds']}s p2p={pw['watch_p2p']} "
            f"groups={pw['watch_groups']} maxChats={pw['max_chats']}"
        )
    while True:
        if stop_event is not None and stop_event.is_set():
            return
        try:
            watch_once(cfg, store, state, audit, log=log)
        except Exception as exc:
            state.update_watch(lastError=str(exc)[:300])
            state.record_error(f"personal watch scan failed: {exc}")
            if log:
                log(f"personal watch scan failed: {exc}")
        deadline = time.time() + max(1, int(pw["poll_seconds"]))
        while time.time() < deadline:
            if stop_event is not None and stop_event.is_set():
                return
            time.sleep(min(1.0, max(0.1, deadline - time.time())))
