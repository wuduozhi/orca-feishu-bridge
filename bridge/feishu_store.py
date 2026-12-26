#!/usr/bin/env python3
"""飞书桥共享状态小工具：topics.json / chat-context.md（仅标准库）。

与自研微信桥（wechat-bridge）共用同一份：
  ~/.orca/bots/github/feishu/topics.json
  ~/.orca/bots/github/feishu/chat-context.md

锁协议与微信桥逐字兼容（见 src/lock.ts / bin/wechat-bridge.mjs）：
  - 锁文件为 <目标文件>.lock；
  - O_CREAT|O_EXCL|O_WRONLY 创建（权限 0600），内容 {"pid": <pid>, "at": <ms>}；
  - 拿不到时轮询（约 8ms），默认 3 秒超时；
  - 锁文件 mtime 超过 30 秒视为残留锁，删除后重试；
  - 持锁期间：重新读取文件 → 合并修改 → 同目录临时文件 → os.replace 原子替换 → chmod 0600；
  - 释放时 unlink 锁文件。

用法（与微信桥 CLI 等价的子命令）：
  feishu_store.py topics list [--file <topics.json>]
  feishu_store.py topics touch --slug <slug> [--channel feishu] [--user <id>] [--file <topics.json>]
  feishu_store.py topics upsert --slug <slug> [--name <名称>] [--chat-id <chat_id>]
                                [--feishu-chat-id <oc_...>]... [--feishu-chat-ids "oc_a,oc_b"]
                                [--summary <摘要>] [--keywords "a,b,c"]
                                [--archived true|false] [--channel feishu] [--user <id>]
                                [--file <topics.json>]
  feishu_store.py context append --topic <主题名>
                                (--question <文本>|--question-file <文件>)
                                (--answer <文本>|--answer-file <文件>)
                                [--max-lines 20] [--file <chat-context.md>]

路径覆盖（优先级从高到低）：
  --file <路径> / --bot-home <目录>
  环境变量 FEISHU_TOPICS_FILE / FEISHU_CHAT_CONTEXT_FILE
  环境变量 FEISHU_BOT_HOME（其下 feishu/）
  默认 bot home：~/.orca/bots/github

本工具不依赖、不导入、不调用微信桥的 CLI 或插件；两边只通过共享文件与同一套锁协议协作。
"""

import json
import os
import random
import sys
import time

DEFAULT_BOT_HOME = os.path.join(os.path.expanduser("~"), ".orca", "bots", "github")
DEFAULT_STICKY_SECONDS = 300
CHAT_CONTEXT_MAX_LINES = 20

LOCK_TIMEOUT_MS = 3000
LOCK_STALE_MS = 30_000
LOCK_POLL_SECONDS = 0.008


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


def local_stamp(when=None):
    d = when or time.localtime()
    return time.strftime("%Y-%m-%dT%H:%M:%S", d)


def context_stamp(when=None):
    d = when or time.localtime()
    return time.strftime("%Y-%m-%d %H:%M", d)


# ---------------------------------------------------------------------------
# 锁 + 原子写（与微信桥逐字兼容）
# ---------------------------------------------------------------------------


class LockTimeout(RuntimeError):
    pass


def acquire_file_lock(lock_path, timeout_ms=LOCK_TIMEOUT_MS, stale_ms=LOCK_STALE_MS, now=None):
    """拿锁并返回幂等的释放函数；超时抛 LockTimeout。"""
    now_fn = now or now_ms
    started_at = now_fn()
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                payload = json.dumps({"pid": os.getpid(), "at": now_fn()}, separators=(",", ":"))
                os.write(fd, payload.encode("utf-8"))
            finally:
                os.close(fd)
            released = [False]

            def release():
                if released[0]:
                    return
                released[0] = True
                try:
                    os.unlink(lock_path)
                except OSError:
                    pass

            return release
        except FileExistsError:
            try:
                st = os.stat(lock_path)
                if now_fn() - st.st_mtime * 1000 > stale_ms:
                    try:
                        os.unlink(lock_path)
                    except OSError:
                        pass
                    continue
            except OSError:
                pass
            if now_fn() - started_at >= timeout_ms:
                raise LockTimeout("无法获取文件锁：%s" % lock_path)
            time.sleep(LOCK_POLL_SECONDS)


class file_lock(object):
    """上下文管理器：持锁执行 fn 中的读改写，退出时一定释放。"""

    def __init__(self, lock_path, timeout_ms=LOCK_TIMEOUT_MS, stale_ms=LOCK_STALE_MS):
        self.lock_path = lock_path
        self.timeout_ms = timeout_ms
        self.stale_ms = stale_ms
        self._release = None

    def __enter__(self):
        self._release = acquire_file_lock(
            self.lock_path, timeout_ms=self.timeout_ms, stale_ms=self.stale_ms
        )
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._release is not None:
            self._release()
            self._release = None
        return False


def write_file_atomic(file_path, content, mode=0o600):
    """同目录临时文件 + os.replace 原子替换；写完 chmod。"""
    directory = os.path.dirname(os.path.abspath(file_path))
    os.makedirs(directory, exist_ok=True)
    tmp = "%s.tmp-%s-%s-%s" % (
        file_path,
        os.getpid(),
        int(time.time() * 1000),
        random.randrange(1000000),
    )
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode)
    try:
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(content)
                fh.flush()
                os.fsync(fh.fileno())
        except BaseException:
            # os.fdopen 成功后由 with 负责关闭；失败时兜底关闭 fd
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        os.replace(tmp, file_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:
        os.chmod(file_path, mode)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# 参数与路径
# ---------------------------------------------------------------------------


def parse_args(argv):
    """与微信桥 CLI 相同：支持 --key value、--key=value、--flag（值为 True）。"""
    opts = {"_": []}
    repeatable = ("file", "feishu-chat-id")
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg.startswith("--") and len(arg) > 2:
            eq = arg.find("=")
            if eq > 0:
                key = arg[2:eq]
                value = arg[eq + 1 :]
            else:
                key = arg[2:]
                nxt = argv[i + 1] if i + 1 < len(argv) else None
                if nxt is None or (nxt.startswith("--") and len(nxt) > 2):
                    value = True
                else:
                    value = nxt
                    i += 1
            if key in repeatable:
                opts.setdefault(key, [])
                opts[key].append(value)
            else:
                opts[key] = value
        else:
            opts["_"].append(arg)
        i += 1
    return opts


def last_opt(opts, key, default=""):
    value = opts.get(key, default)
    if isinstance(value, list):
        value = value[-1] if value else default
    return value


def text_opt(opts, key):
    value = opts.get(key)
    return value.strip() if isinstance(value, str) else ""


def resolve_bot_home(opts):
    configured = last_opt(opts, "bot-home", "")
    if isinstance(configured, str) and configured.strip():
        return expand_home(configured)
    env_home = os.environ.get("FEISHU_BOT_HOME", "").strip()
    if env_home:
        return expand_home(env_home)
    return DEFAULT_BOT_HOME


def _resolve_shared_file(opts, env_file_key, filename):
    file_opt = last_opt(opts, "file", "")
    if isinstance(file_opt, str) and file_opt.strip():
        return expand_home(file_opt)
    bot_home_opt = last_opt(opts, "bot-home", "")
    if isinstance(bot_home_opt, str) and bot_home_opt.strip():
        return os.path.join(expand_home(bot_home_opt), "feishu", filename)
    env_file = os.environ.get(env_file_key, "").strip()
    if env_file:
        return expand_home(env_file)
    return os.path.join(resolve_bot_home(opts), "feishu", filename)


def resolve_topics_file(opts):
    return _resolve_shared_file(opts, "FEISHU_TOPICS_FILE", "topics.json")


def resolve_context_file(opts):
    return _resolve_shared_file(opts, "FEISHU_CHAT_CONTEXT_FILE", "chat-context.md")


def read_text_file(file_path):
    if file_path == "-":
        return sys.stdin.read()
    return open(expand_home(file_path), "r", encoding="utf-8").read()


def read_text_opt(opts, name):
    direct = opts.get(name)
    if isinstance(direct, str) and direct.strip():
        return direct
    file_key = name + "-file"
    file_path = opts.get(file_key)
    if isinstance(file_path, str) and file_path:
        return read_text_file(file_path)
    return ""


# ---------------------------------------------------------------------------
# topics.json（格式与微信桥 / 飞书桥一致，保留所有未知字段）
# ---------------------------------------------------------------------------


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def read_topics_doc(file_path):
    empty = {"version": 1, "sticky_seconds": DEFAULT_STICKY_SECONDS, "updated_at": "", "topics": []}
    try:
        if not file_path or not os.path.exists(file_path):
            return False, empty, None
        with open(file_path, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
        if not isinstance(parsed, dict):
            return True, empty, "topics.json 不是 JSON 对象"
        raw = dict(parsed)
        raw_topics = raw.get("topics")
        topics = [t for t in raw_topics if isinstance(t, dict)] if isinstance(raw_topics, list) else []
        doc = dict(raw)
        doc["version"] = raw["version"] if is_number(raw.get("version")) else 1
        doc["sticky_seconds"] = (
            raw["sticky_seconds"] if is_number(raw.get("sticky_seconds")) else DEFAULT_STICKY_SECONDS
        )
        doc["updated_at"] = raw["updated_at"] if isinstance(raw.get("updated_at"), str) else ""
        doc["topics"] = topics
        return True, doc, None
    except Exception as exc:  # JSON 解析/IO 错误与微信桥一样转成 error 文本
        return True, empty, str(exc)


def write_topics_doc(file_path, doc):
    write_file_atomic(file_path, json.dumps(doc, ensure_ascii=False, indent=2) + "\n", 0o600)


def channels_of(topic):
    out = []

    def add(channel):
        channel = channel.strip().lower()
        if channel and channel not in out:
            out.append(channel)

    channels = topic.get("channels")
    if isinstance(channels, list):
        for c in channels:
            if isinstance(c, str) and c.strip():
                add(c)
    feishu_ids = topic.get("feishu_chat_ids")
    if isinstance(feishu_ids, list) and len(feishu_ids) > 0:
        add("feishu")
    wechat_ids = topic.get("wechat_user_ids")
    if isinstance(wechat_ids, list) and len(wechat_ids) > 0:
        add("weixin")
    return out


def clean_string_array(value, limit=32):
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        if isinstance(item, str) and item.strip():
            out.append(item.strip())
            if len(out) >= limit:
                break
    return out


def topic_write_opts(opts):
    channel_raw = last_opt(opts, "channel", "feishu")
    channel = channel_raw.strip().lower() if isinstance(channel_raw, str) else "feishu"
    user = text_opt(opts, "user")
    return {"channel": channel or "feishu", "user": user}


def apply_channel(topic, write_opts):
    if write_opts.get("channel"):
        channels = channels_of(topic)
        if write_opts["channel"] not in channels:
            channels.append(write_opts["channel"])
        topic["channels"] = channels
    if write_opts.get("channel") == "weixin" and write_opts.get("user"):
        ids = clean_string_array(topic.get("wechat_user_ids"))
        if write_opts["user"] not in ids:
            ids.append(write_opts["user"])
        topic["wechat_user_ids"] = ids


def parse_archived(value):
    if value is True:
        return True
    if not isinstance(value, str):
        return None
    raw = value.strip().lower()
    if raw in ("true", "1"):
        return True
    if raw in ("false", "0"):
        return False
    return None


def requested_feishu_chat_ids(opts):
    out = []
    repeated = opts.get("feishu-chat-id")
    if isinstance(repeated, list):
        for value in repeated:
            if isinstance(value, str) and value.strip():
                out.append(value.strip())
    elif isinstance(repeated, str) and repeated.strip():
        out.append(repeated.strip())
    csv = opts.get("feishu-chat-ids")
    if isinstance(csv, str):
        for part in csv.replace("，", ",").split(","):
            if part.strip():
                out.append(part.strip())
    deduped = []
    for value in out:
        if value not in deduped:
            deduped.append(value)
    return deduped


def cmd_topics(args):
    if args and args[0] in ("-h", "--help", "help"):
        print(TOPICS_USAGE)
        return 0
    sub = args[0] if args and not args[0].startswith("-") else "list"
    rest = args[1:] if args and not args[0].startswith("-") else args
    opts = parse_args(rest)
    file_path = resolve_topics_file(opts)
    write_opts = topic_write_opts(opts)

    if sub == "list":
        exists, doc, error = read_topics_doc(file_path)
        payload = {
            "file": file_path,
            "exists": exists,
            "error": error,
            "updated_at": doc.get("updated_at", ""),
            "sticky_seconds": doc.get("sticky_seconds", DEFAULT_STICKY_SECONDS),
            "topics": [
                {
                    "slug": t.get("slug"),
                    "name": t.get("name"),
                    "chat_id": t.get("chat_id"),
                    "last_active": t.get("last_active"),
                    "archived": t.get("archived") is True,
                    "channels": channels_of(t),
                }
                for t in doc.get("topics") or []
            ],
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if sub == "touch":
        slug = text_opt(opts, "slug")
        if not slug:
            sys.stderr.write(
                "用法：topics touch --slug <slug> [--channel feishu] [--user <id>] [--file <topics.json>]\n"
            )
            return 2
        stamp = local_stamp()
        os.makedirs(os.path.dirname(os.path.abspath(file_path)), exist_ok=True)
        with file_lock(file_path + ".lock"):
            exists, doc, error = read_topics_doc(file_path)
            if not exists or error:
                result = None
            else:
                topics = list(doc.get("topics") or [])
                index = next(
                    (i for i, t in enumerate(topics) if str(t.get("slug") or "") == slug), -1
                )
                if index < 0:
                    result = None
                else:
                    topic = dict(topics[index])
                    apply_channel(topic, write_opts)
                    topic["last_active"] = stamp
                    topics[index] = topic
                    next_doc = dict(doc)
                    next_doc["topics"] = topics
                    next_doc["updated_at"] = stamp
                    write_topics_doc(file_path, next_doc)
                    result = topic
        if result is None:
            sys.stderr.write("主题 slug=%s 不存在（%s），未做修改。\n" % (slug, file_path))
            return 1
        print(
            "已更新主题 %s（%s）last_active=%s channels=%s"
            % (
                result.get("slug", ""),
                result.get("name") or "",
                result.get("last_active", ""),
                ",".join(channels_of(result)),
            )
        )
        return 0

    if sub == "upsert":
        slug = text_opt(opts, "slug")
        if not slug:
            sys.stderr.write(
                "用法：topics upsert --slug <slug> [--name <名称>] [--chat-id <chat_id>] "
                "[--feishu-chat-id <oc_...>]... [--summary <摘要>] [--keywords \"a,b,c\"] "
                "[--archived true|false] [--channel feishu] [--user <id>] [--file <topics.json>]\n"
            )
            return 2
        stamp = local_stamp()
        keywords_raw = last_opt(opts, "keywords", "")
        keywords = []
        if isinstance(keywords_raw, str):
            keywords = [
                part.strip()
                for part in keywords_raw.replace("，", ",").split(",")
                if part.strip()
            ]
        name = text_opt(opts, "name")
        chat_id = text_opt(opts, "chat-id")
        summary = text_opt(opts, "summary")
        archived = parse_archived(opts.get("archived"))
        extra_chat_ids = requested_feishu_chat_ids(opts)
        os.makedirs(os.path.dirname(os.path.abspath(file_path)), exist_ok=True)
        with file_lock(file_path + ".lock"):
            exists, doc, error = read_topics_doc(file_path)
            if error:
                raise RuntimeError("读取 topics.json 失败：%s" % error)
            if exists:
                base = dict(doc)
                topics = list(doc.get("topics") or [])
            else:
                base = {
                    "version": 1,
                    "sticky_seconds": DEFAULT_STICKY_SECONDS,
                    "updated_at": stamp,
                    "topics": [],
                }
                topics = []
            created = False
            index = next((i for i, t in enumerate(topics) if str(t.get("slug") or "") == slug), -1)
            if index < 0:
                created = True
                topics.append(
                    {
                        "slug": slug,
                        "name": name or slug,
                        "keywords": keywords[:8],
                        "summary": summary,
                        "chat_id": chat_id,
                        "feishu_chat_ids": [],
                        "created_at": stamp,
                        "last_active": stamp,
                        "archived": False,
                    }
                )
                index = len(topics) - 1
            topic = dict(topics[index])
            if name:
                topic["name"] = name
            if chat_id:
                topic["chat_id"] = chat_id
            if summary:
                topic["summary"] = summary
            if keywords:
                topic["keywords"] = keywords[:8]
            if archived is not None:
                topic["archived"] = archived
            existing_chat_ids = clean_string_array(topic.get("feishu_chat_ids"))
            for value in extra_chat_ids:
                if value not in existing_chat_ids:
                    existing_chat_ids.append(value)
            topic["feishu_chat_ids"] = existing_chat_ids
            apply_channel(topic, write_opts)
            topic["last_active"] = stamp
            topics[index] = topic
            next_doc = dict(base)
            next_doc["version"] = base["version"] if is_number(base.get("version")) else 1
            sticky = base.get("sticky_seconds")
            next_doc["sticky_seconds"] = (
                sticky if is_number(sticky) and sticky > 0 else DEFAULT_STICKY_SECONDS
            )
            next_doc["updated_at"] = stamp
            next_doc["topics"] = topics
            write_topics_doc(file_path, next_doc)
        print(
            "%s主题 %s（%s）chat_id=%s channels=%s"
            % (
                "已新建" if created else "已合并",
                topic.get("slug", ""),
                topic.get("name") or "",
                topic.get("chat_id") or "-",
                ",".join(channels_of(topic)),
            )
        )
        return 0

    sys.stderr.write("未知 topics 子命令：%s（可用：list / touch / upsert）\n" % sub)
    return 2


# ---------------------------------------------------------------------------
# chat-context.md（每行一轮，保留开头 HTML 注释，只保留最后 20 行）
# ---------------------------------------------------------------------------


def truncate_chars(text, max_chars):
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= max_chars else flat[:max_chars] + "…"


def format_context_line(topic_name, question, answer, when=None):
    topic = truncate_chars(topic_name, 24) or "未分类"
    return "- %s [%s] 用户：%s ／ 我：%s" % (
        context_stamp(when),
        topic,
        truncate_chars(question, 50),
        truncate_chars(answer, 80),
    )


def parse_max_lines(value):
    if not isinstance(value, str) or not value.strip():
        return CHAT_CONTEXT_MAX_LINES
    try:
        number = float(value)
    except ValueError:
        return CHAT_CONTEXT_MAX_LINES
    if number != number or number in (float("inf"), float("-inf")):
        return CHAT_CONTEXT_MAX_LINES
    parsed = int(number)
    if parsed == 0:
        return CHAT_CONTEXT_MAX_LINES
    return max(1, parsed)


def cmd_context(args):
    if args and args[0] in ("-h", "--help", "help"):
        print(CONTEXT_USAGE)
        return 0
    sub = args[0] if args and not args[0].startswith("-") else "append"
    rest = args[1:] if args and not args[0].startswith("-") else args
    opts = parse_args(rest)
    if sub != "append":
        sys.stderr.write(
            "用法：context append --topic <主题名> --question-file <q> --answer-file <a> [--file <chat-context.md>]\n"
        )
        return 2
    file_path = resolve_context_file(opts)
    topic_name = text_opt(opts, "topic") or text_opt(opts, "name") or "未分类"
    question = read_text_opt(opts, "question")
    answer = read_text_opt(opts, "answer")
    if not question.strip() or not answer.strip():
        sys.stderr.write("context append 需要 --question/--question-file 与 --answer/--answer-file。\n")
        return 2
    line = format_context_line(topic_name, question, answer)
    max_lines = parse_max_lines(last_opt(opts, "max-lines", ""))
    os.makedirs(os.path.dirname(os.path.abspath(file_path)), exist_ok=True)
    with file_lock(file_path + ".lock"):
        leading = []
        content = []
        if os.path.exists(file_path):
            with open(file_path, "r", encoding="utf-8") as fh:
                existing = fh.read().split("\n")
            i = 0
            while i < len(existing) and existing[i].lstrip().startswith("<!--"):
                leading.append(existing[i])
                if "-->" in existing[i]:
                    i += 1
                    break
                i += 1
            content = [l for l in existing[i:] if l.strip()]
        content.append(line.replace("\r", " ").replace("\n", " ").strip())
        content = content[-max_lines:]
        write_file_atomic(file_path, "\n".join(leading + content) + "\n", 0o600)
    print("已追加上下文并保留最后 %d 行：%s" % (len(content), file_path))
    return 0


TOPICS_USAGE = """用法：
  feishu_store.py topics list [--file <topics.json>]
  feishu_store.py topics touch --slug <slug> [--channel feishu] [--user <id>] [--file <topics.json>]
  feishu_store.py topics upsert --slug <slug> [--name <名称>] [--chat-id <chat_id>]
                                [--feishu-chat-id <oc_...>]... [--feishu-chat-ids "oc_a,oc_b"]
                                [--summary <摘要>] [--keywords "a,b,c"]
                                [--archived true|false] [--channel feishu] [--user <id>]
                                [--file <topics.json>]"""

CONTEXT_USAGE = """用法：
  feishu_store.py context append --topic <主题名>
                                (--question <文本>|--question-file <文件>)
                                (--answer <文本>|--answer-file <文件>)
                                [--max-lines 20] [--file <chat-context.md>]"""

HELP_TEXT = """飞书桥共享状态工具（topics.json / chat-context.md，仅标准库）

%s

%s

路径默认 ~/.orca/bots/github/feishu/...，可用 --file / --bot-home 或环境变量覆盖：
  FEISHU_BOT_HOME、FEISHU_TOPICS_FILE、FEISHU_CHAT_CONTEXT_FILE
锁协议与微信桥相同：<文件>.lock，O_CREAT|O_EXCL，8ms 轮询，3s 超时，30s 残留锁。""" % (
    TOPICS_USAGE,
    CONTEXT_USAGE,
)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    cmd = args[0] if args else None
    rest = args[1:] if args else []
    try:
        if cmd in ("topics",):
            return cmd_topics(rest)
        if cmd in ("context",):
            return cmd_context(rest)
        if cmd in ("help", "--help", "-h"):
            print(HELP_TEXT)
            return 0
        if cmd is None:
            print(HELP_TEXT)
            return 2
        sys.stderr.write("未知命令：%s\n\n%s\n" % (cmd, HELP_TEXT))
        return 2
    except Exception as exc:
        sys.stderr.write("错误：%s\n" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
