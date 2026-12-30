#!/usr/bin/env python3
"""Feishu -> Orca bridge.

Listens on the Feishu app's long connection for direct/group messages sent to
the bot, and forwards each one into the bot's queue as a request.

The reply path is the reverse: whoever answers runs
  lark-cli im +messages-send --as bot --chat-id <chat_id> --markdown @reply.txt
(write the reply to a file with real newlines; literal \n in --text is not
rendered as a line break by Feishu).

Configuration comes from environment variables (set by the Orca plugin):
  FEISHU_OWNER_OPEN_ID, FEISHU_OWNER_CHAT_ID, FEISHU_AUTOMATION_ID,
  FEISHU_DEBOUNCE_SECONDS, FEISHU_SWEEP_SECONDS, ORCA_CLI_COMMAND, HOME, PATH
with optional fallbacks in <botHome>/feishu/bridge-config.json:
  {"ownerOpenId": "ou_...", "ownerChatId": "oc_..."}
A missing ownerOpenId skips all incoming messages; a missing ownerChatId
disables the fallback sweep.

Run by the Orca feishu-bridge plugin (or launchd); logs to logs/feishu-bridge.log.
"""
import json
import os
import subprocess
import sys
import threading
import time

# `python3 -I` drops the script directory from sys.path, so add it before importing siblings.
_SCRIPT_DIR = os.path.dirname(os.path.realpath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from feishu_personal import (  # noqa: E402
    AuditLog,
    DraftStore,
    StateStore,
    build_config,
    handle_bot_command,
    handle_reaction_event,
    now_ms,
    watch_loop,
)

HOME = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG = os.path.join(HOME, "logs", "feishu-bridge.log")
STATE = os.path.join(HOME, "logs", "feishu-bridge-seen.json")

CONFIG_PATH = os.path.join(HOME, "feishu", "bridge-config.json")


def load_config():
    """Optional local config in <botHome>/feishu/bridge-config.json."""
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            doc = json.load(f)
        return doc if isinstance(doc, dict) else {}
    except Exception:
        return {}


CONFIG = load_config()
OWNER_OPEN_ID = (os.environ.get("FEISHU_OWNER_OPEN_ID") or str(CONFIG.get("ownerOpenId") or "")).strip()
QUEUE = os.path.join(HOME, "logs", "feishu-queue")
TOPICS = os.path.join(HOME, "feishu", "topics.json")
AUTOMATION_ID = (os.environ.get("FEISHU_AUTOMATION_ID") or "").strip()
# Messages that arrive close together are coalesced into one run: without this,
# each message starts its own run, several runs see the same queue files and the
# owner gets duplicate replies.
DEBOUNCE_SECONDS = float(os.environ.get("FEISHU_DEBOUNCE_SECONDS", "8"))
# A message this soon after the topic's last reply is a follow-up ("那这个呢"),
# so the router is told which topic to continue instead of re-classifying it.
STICKY_SECONDS = float(os.environ.get("FEISHU_STICKY_SECONDS", "300"))

EVENT_KEY = "im.message.receive_v1"
REACTION_EVENT_KEY = "im.message.reaction.created_v1"
# Fallback sweep: catches messages the long connection missed while it was
# disconnected (Feishu does not replay events for a dropped WS connection).
OWNER_CHAT_ID = (os.environ.get("FEISHU_OWNER_CHAT_ID") or str(CONFIG.get("ownerChatId") or "")).strip()
SWEEP_SECONDS = float(os.environ.get("FEISHU_SWEEP_SECONDS", "20"))
SWEEP_STATE = os.path.join(HOME, "logs", "feishu-bridge-sweep.json")

PERSONAL_CONFIG = build_config(HOME, os.environ, CONFIG, OWNER_OPEN_ID, OWNER_CHAT_ID)
PERSONAL_STATE = StateStore(PERSONAL_CONFIG["state_file"])
PERSONAL_STORE = DraftStore(PERSONAL_CONFIG["draft_store"])
PERSONAL_AUDIT = AuditLog(PERSONAL_CONFIG["audit_log"])


def log(msg):
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(f"{stamp} {msg}\n")


def record_error(msg):
    log(msg)
    try:
        PERSONAL_STATE.record_error(msg)
    except Exception:
        pass


def load_seen():
    try:
        with open(STATE, encoding="utf-8") as f:
            return set(json.load(f))
    except Exception:
        return set()


def save_seen(seen):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(list(seen)[-500:], f)


def message_text(msg_type, content):
    """Plain text of a text or rich-text (post) message."""
    if msg_type == "text":
        return (content or "").strip()
    if msg_type == "post":
        try:
            doc = json.loads(content)
        except Exception:
            return ""
        # Some post payloads wrap the document in a locale key (zh_cn / en_us / ...).
        if isinstance(doc, dict) and "content" not in doc and "title" not in doc:
            for key in ("zh_cn", "en_us", "ja_jp"):
                if isinstance(doc.get(key), dict):
                    doc = doc[key]
                    break
        if not isinstance(doc, dict):
            return ""
        parts = []
        title = (doc.get("title") or "").strip()
        if title:
            parts.append(title)
        for block in doc.get("content") or []:
            chunks = []
            for node in (block or []):
                if not isinstance(node, dict):
                    continue
                if node.get("text"):
                    chunks.append(node.get("text", ""))
                elif node.get("image_key"):
                    chunks.append(f"![Image]({node['image_key']})")
            line = "".join(chunks)
            if line.strip():
                parts.append(line)
        return "\n".join(parts).strip()
    return ""


def mget_text(message_id):
    """Plain text of a message the event carries no readable content for (merge_forward)."""
    try:
        out = subprocess.run(
            ["lark-cli", "im", "+messages-mget", "--as", "bot", "--message-ids", message_id],
            capture_output=True, text=True, timeout=60,
        )
        data = json.loads(out.stdout)
        for item in (data.get("data") or {}).get("messages") or []:
            content = item.get("content") or ""
            if item.get("msg_type") == "merge_forward":
                lines = [
                    ln.rstrip() for ln in content.splitlines()
                    if ln.strip() and ln.strip() not in ("<forwarded_messages>", "</forwarded_messages>")
                ]
                if lines:
                    return "\n".join(lines)
    except Exception as exc:
        log(f"mget failed {message_id}: {exc}")
    return ""


def mget_image_key(message_id):
    """Fallback: read the message via mget and pull the key out of '[Image: img_...]'."""
    try:
        import re
        out = subprocess.run(
            ["lark-cli", "im", "+messages-mget", "--as", "bot",
             "--message-id", message_id],
            capture_output=True, text=True, timeout=60,
        )
        data = json.loads(out.stdout)
        msgs = (data.get("data") or {}).get("messages") or []
        content = msgs[0].get("content") if msgs else ""
        m = re.search(r"\[Image:\s*(img_[^\]]+)\]", content or "")
        return m.group(1).strip() if m else ""
    except Exception as exc:
        log(f"mget image key failed {message_id}: {exc}")
    return ""


def mget_any_text(message_id):
    """Read a message back via mget and return its flattened text.

    Fallback for post payloads whose event content cannot be parsed, or for any
    other type that carries readable text.
    """
    try:
        out = subprocess.run(
            ["lark-cli", "im", "+messages-mget", "--as", "bot", "--message-ids", message_id],
            capture_output=True, text=True, timeout=60,
        )
        data = json.loads(out.stdout)
        for item in (data.get("data") or {}).get("messages") or []:
            content = (item.get("content") or "").strip()
            lines = [
                ln.rstrip() for ln in content.splitlines()
                if ln.strip() and ln.strip() not in ("<forwarded_messages>", "</forwarded_messages>")
            ]
            if lines:
                return "\n".join(lines)
    except Exception as exc:
        log(f"mget fallback failed {message_id}: {exc}")
    return ""


def download_image(message_id, key):
    """Download an image by file key; return the saved local path ('' on failure)."""
    if not key:
        return ""
    tmp = f"/tmp/feishu-img-{message_id}.png"
    try:
        out = subprocess.run(
            [
                "lark-cli", "im", "+messages-resources-download", "--as", "bot",
                "--message-id", message_id, "--file-key", key,
                "--type", "image", "--output", tmp,
            ],
            capture_output=True, text=True, timeout=120,
        )
        data = json.loads(out.stdout)
        saved = (data.get("data") or {}).get("saved_path") or ""
    except Exception as exc:
        log(f"image download failed {message_id}: {exc}")
        return ""
    if out.returncode != 0 or not saved:
        log(f"image download failed {message_id}: {out.stdout.strip()[:200]} {out.stderr.strip()[:200]}")
        return ""
    dest_dir = os.path.join(HOME, "logs", "feishu-images")
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, f"{message_id}.png")
    try:
        import shutil
        shutil.move(saved, dest)
    except Exception as exc:
        log(f"image move failed {message_id}: {exc}")
        return ""
    log(f"saved image {message_id} -> {dest}")
    return dest


def image_path(message_id, content):
    """Download an image message; return the saved local path ('' on failure)."""
    try:
        key = (json.loads(content or "{}").get("image_key") or "").strip()
    except Exception:
        key = ""
    if not key:
        key = mget_image_key(message_id)
    if not key:
        log(f"image key missing {message_id}")
        return ""
    return download_image(message_id, key)


def ack(message_id):
    """Put a [在做了] (OnIt) reaction on the incoming message so the owner knows it was received."""
    try:
        out = subprocess.run(
            [
                "lark-cli", "im", "reactions", "create", "--as", "bot",
                "--params", json.dumps({"message_id": message_id}),
                "--data", json.dumps({"reaction_type": {"emoji_type": "OnIt"}}),
            ],
            capture_output=True, text=True, timeout=30,
        )
        if out.returncode != 0 or not ('"ok": true' in out.stdout or '"code": 0' in out.stdout):
            log(f"ack failed {message_id}: {out.stdout.strip()[:200]} {out.stderr.strip()[:200]}")
    except Exception as exc:
        log(f"ack error {message_id}: {exc}")


_pending_lock = threading.Lock()
_pending_ids = set()
_pending_seen = None
_pending_timer = None


def _fire_run():
    """Start one run that picks up whatever is queued, after the burst settled."""
    global _pending_timer
    with _pending_lock:
        ids = set(_pending_ids)
        _pending_ids.clear()
        _pending_timer = None
        seen = _pending_seen
    if not ids:
        return
    log(f"triggering run for {len(ids)} message(s): {' '.join(sorted(ids))}")
    cmd = [os.environ.get("ORCA_CLI_COMMAND", "orca"), "automations", "run", AUTOMATION_ID]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if out.returncode == 0:
            if seen is not None:
                seen.update(ids)
                save_seen(seen)
        else:
            log(f"run trigger failed rc={out.returncode} {out.stderr.strip()[:200]}")
    except Exception as exc:
        log(f"run trigger failed for {' '.join(sorted(ids))}: {exc}")


def schedule_run(msg_id, seen):
    """Coalesce a burst of messages into a single run, a few seconds after the last one."""
    global _pending_timer, _pending_seen
    with _pending_lock:
        _pending_ids.add(msg_id)
        _pending_seen = seen
        if _pending_timer is not None:
            _pending_timer.cancel()
        _pending_timer = threading.Timer(DEBOUNCE_SECONDS, _fire_run)
        _pending_timer.daemon = True
        _pending_timer.start()


def topic_hint(chat_id):
    """The topic this message most likely continues, if answered to recently.

    topics.json is maintained by the agent side (feishu/README.md); the bridge only
    reads it. Returns {slug, name, chat_id, last_active} or None.
    """
    try:
        with open(TOPICS, encoding="utf-8") as f:
            doc = json.load(f)
    except Exception:
        return None
    best = None
    for t in doc.get("topics") or []:
        if t.get("archived") or not t.get("chat_id"):
            continue
        if chat_id not in (t.get("feishu_chat_ids") or []):
            continue
        try:
            ts = time.mktime(time.strptime(t.get("last_active") or "", "%Y-%m-%dT%H:%M:%S"))
        except Exception:
            continue
        if best is None or ts > best[0]:
            best = (ts, t)
    if best is None:
        return None
    ts, t = best
    if time.time() - ts > STICKY_SECONDS:
        return None
    return {
        "slug": t.get("slug"),
        "name": t.get("name"),
        "chat_id": t.get("chat_id"),
        "last_active": t.get("last_active"),
    }


def quoted_message(parent_id):
    """Sender + text of the message a reply is quoting, if it can be read."""
    try:
        out = subprocess.run(
            ["lark-cli", "im", "+messages-mget", "--as", "bot", "--message-id", parent_id],
            capture_output=True, text=True, timeout=60,
        )
        data = json.loads(out.stdout)
        msgs = (data.get("data") or {}).get("messages") or []
        if not msgs:
            return {}
        m = msgs[0]
        text = (m.get("content") or "").strip()
        if not text:
            return {}
        if len(text) > 1500:
            text = text[:1500] + "…（已截断）"
        sender = (m.get("sender") or {}).get("name") or "对方"
        return {"message_id": parent_id, "sender": sender, "text": text}
    except Exception as exc:
        log(f"quoted message failed {parent_id}: {exc}")
        return {}


_handled_lock = threading.Lock()
_handled_ids = set()


def already_recorded(msg_id):
    """True if this message already has a queue file (pending or done)."""
    for d in (QUEUE, os.path.join(QUEUE, "done")):
        try:
            if any(name.endswith(f"-{msg_id}.json") for name in os.listdir(d)):
                return True
        except Exception:
            pass
    return False


def enqueue(msg_id, text, chat_id, chat_type, quoted, seen, do_ack=True):
    """Write the queue JSON and schedule a run. Used by both the event path and the sweeper."""
    with _handled_lock:
        if msg_id in _handled_ids or already_recorded(msg_id):
            return False
        _handled_ids.add(msg_id)

    if do_ack:
        ack(msg_id)

    payload = {
        "chat_id": chat_id,
        "chat_type": chat_type,
        "message_id": msg_id,
        "text": text,
        "received_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    hint = topic_hint(chat_id)
    if hint:
        payload["sticky_topic"] = hint
        log(f"sticky topic for {msg_id}: {hint.get('slug')}")
    if quoted and quoted.get("text"):
        payload["quoted"] = quoted
    os.makedirs(QUEUE, exist_ok=True)
    queue_path = os.path.join(QUEUE, f"{int(time.time() * 1000)}-{msg_id}.json")
    with open(queue_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    log(f"queued {msg_id}")

    if not AUTOMATION_ID:
        log("no FEISHU_AUTOMATION_ID set; message queued but nothing was started")
        seen.add(msg_id)
        save_seen(seen)
        return True

    schedule_run(msg_id, seen)
    return True


def forward(evt, seen):
    msg_id = evt.get("message_id") or evt.get("id")
    if not msg_id or msg_id in seen or already_recorded(msg_id):
        return
    if evt.get("sender_type") != "user":
        return
    if evt.get("sender_id") != OWNER_OPEN_ID:
        log(f"skip sender {evt.get('sender_id')}")
        return
    msg_type = evt.get("message_type")
    text = message_text(msg_type, evt.get("content"))
    if msg_type == "text" and text:
        # Owner commands for drafts are handled here and never reach the sorter queue.
        try:
            if handle_bot_command(
                PERSONAL_CONFIG, PERSONAL_STORE, PERSONAL_AUDIT, text,
                evt.get("chat_id") or OWNER_CHAT_ID, msg_id, state=PERSONAL_STATE,
            ):
                seen.add(msg_id)
                save_seen(seen)
                log(f"handled owner command {msg_id}")
                return
        except Exception as exc:
            record_error(f"owner command failed {msg_id}: {exc}")
    if not text and msg_type == "merge_forward":
        text = mget_text(msg_id)
    if not text and msg_type == "post":
        # Mixed text+image posts can arrive with content we cannot parse; read it back.
        text = mget_any_text(msg_id)
        if text:
            log(f"post text empty for {msg_id}; recovered via mget")
    if not text and msg_type == "image":
        path = image_path(msg_id, evt.get("content"))
        if path:
            text = f"（收到一张图片，已保存到 {path}。请用 Read 工具查看图片内容，再回答。）"
    if not text:
        text = mget_any_text(msg_id)
    if not text:
        text = f"（收到一条 {msg_type} 类型的消息，目前只处理文字、富文本和合并转发，请改用文字发送）"
        log(f"unsupported type {msg_type} id={msg_id}, replying with a note")
    if msg_type == "post":
        import re
        for key in dict.fromkeys(re.findall(r"img_[A-Za-z0-9_-]+", text)):
            path = download_image(msg_id, key)
            if path:
                text += f"\n（图片已保存到 {path}，请用 Read 工具查看图片内容，再回答。）"

    # A reply still means "in the context of that message"; Feishu only gives the
    # event the parent id, so read the quoted text back.
    quoted = quoted_message(evt.get("reply_to") or "") if evt.get("reply_to") else {}
    if quoted.get("text"):
        text = f"（回复 {quoted['sender']} 的消息：{quoted['text']}）\n\n{text}"
        log(f"quoted context for {msg_id}: {quoted['message_id']}")

    chat_id = evt.get("chat_id") or ""
    chat_type = evt.get("chat_type") or "p2p"
    enqueue(msg_id, text, chat_id, chat_type, quoted, seen)


def sweep_once(seen):
    """Poll the chat for owner messages that never arrived over the long connection."""
    try:
        with open(SWEEP_STATE, encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        state = {"last_check": time.time() - 30}
    since = float(state.get("last_check") or (time.time() - 30))
    try:
        out = subprocess.run(
            ["lark-cli", "im", "+chat-messages-list", "--as", "bot",
             "--chat-id", OWNER_CHAT_ID, "--order", "desc", "--page-size", "30"],
            capture_output=True, text=True, timeout=60,
        )
        data = json.loads(out.stdout)
        msgs = (data.get("data") or {}).get("messages") or []
    except Exception as exc:
        log(f"sweep fetch failed: {exc}")
        return
    caught = 0
    for m in reversed(msgs):
        mid = m.get("message_id")
        if not mid or mid in seen or already_recorded(mid):
            continue
        sender = m.get("sender") or {}
        if sender.get("id") != OWNER_OPEN_ID or m.get("deleted"):
            continue
        ct = m.get("create_time") or ""
        try:
            ts = time.mktime(time.strptime(ct, "%Y-%m-%d %H:%M"))
        except Exception:
            ts = time.time()
        # create_time only has minute precision, so allow a minute of slack;
        # already_recorded()/seen keep older messages from being re-queued.
        if ts < since - 90:
            continue
        mtype = m.get("msg_type")
        content = (m.get("content") or "").strip()
        text = ""
        if mtype == "text":
            text = content
        elif mtype == "image":
            import re
            mm = re.search(r"img_[A-Za-z0-9_-]+", content)
            path = download_image(mid, mm.group(0)) if mm else ""
            if path:
                text = f"（收到一张图片，已保存到 {path}。请用 Read 工具查看图片内容，再回答。）"
        else:
            text = mget_any_text(mid) or content
        if not text:
            text = f"（收到一条 {mtype} 类型的消息，请改用文字发送）"
        if mtype == "text":
            try:
                if handle_bot_command(
                    PERSONAL_CONFIG, PERSONAL_STORE, PERSONAL_AUDIT, text,
                    m.get("chat_id") or OWNER_CHAT_ID, mid, state=PERSONAL_STATE,
                ):
                    seen.add(mid)
                    save_seen(seen)
                    log(f"sweep handled owner command {mid}")
                    continue
            except Exception as exc:
                record_error(f"sweep owner command failed {mid}: {exc}")
        log(f"sweep caught missed message {mid} ({mtype}, {ct})")
        if enqueue(mid, text, m.get("chat_id") or OWNER_CHAT_ID, "p2p", {}, seen):
            caught += 1
    state["last_check"] = time.time()
    try:
        os.makedirs(os.path.dirname(SWEEP_STATE), exist_ok=True)
        with open(SWEEP_STATE, "w", encoding="utf-8") as f:
            json.dump(state, f)
    except Exception as exc:
        log(f"sweep state save failed: {exc}")
    if caught:
        log(f"sweep enqueued {caught} missed message(s)")


def sweep_loop(seen):
    if SWEEP_SECONDS <= 0 or not OWNER_CHAT_ID:
        return
    if not os.path.exists(SWEEP_STATE):
        try:
            with open(SWEEP_STATE, "w", encoding="utf-8") as f:
                json.dump({"last_check": time.time() - 30}, f)
        except Exception:
            pass
    while True:
        time.sleep(SWEEP_SECONDS)
        try:
            sweep_once(seen)
        except Exception as exc:
            record_error(f"sweep error: {exc}")


def consumer_loop(name, event_key, handler, seen):
    """Keep one `lark-cli event consume` subprocess alive; update the panel state file."""
    while True:
        PERSONAL_STATE.set_consumer(name, "starting", None, event_key=event_key)
        try:
            proc = subprocess.Popen(
                ["lark-cli", "event", "consume", event_key, "--as", "bot"],
                stdin=subprocess.PIPE,  # an open stdin keeps the consumer alive
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
            )
            log(f"consumer started {event_key} pid={proc.pid}")
            PERSONAL_STATE.set_consumer(name, "online", proc.pid, event_key=event_key)
            for line in proc.stdout:
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    evt = json.loads(line)
                except Exception:
                    continue
                try:
                    handler(evt, seen)
                except Exception as exc:
                    log(f"consumer {event_key} handler error: {exc}")
                    record_error(f"consumer {event_key} handler error: {exc}")
            err = proc.stderr.read()[-400:] if proc.stderr else ""
            log(f"consumer exited {event_key} rc={proc.wait()} {err}")
            PERSONAL_STATE.set_consumer(
                name, "offline", None, last_error=err.strip()[:200], event_key=event_key
            )
        except Exception as exc:
            log(f"consumer {event_key} crashed: {exc}")
            record_error(f"consumer {event_key} crashed: {exc}")
            PERSONAL_STATE.set_consumer(
                name, "offline", None, last_error=str(exc)[:200], event_key=event_key
            )
        time.sleep(5)


def receive_handler(evt, seen):
    forward(evt, seen)


def reaction_handler(evt, seen):
    try:
        result = handle_reaction_event(PERSONAL_CONFIG, PERSONAL_STORE, PERSONAL_AUDIT, evt, log=log)
        if result.get("action") not in ("ignored", None):
            log(f"reaction event handled: {result}")
    except Exception as exc:
        record_error(f"reaction event failed: {exc}")


def personal_watch_thread():
    try:
        watch_loop(PERSONAL_CONFIG, PERSONAL_STORE, PERSONAL_STATE, PERSONAL_AUDIT, log=log)
    except Exception as exc:
        record_error(f"personal watch loop crashed: {exc}")


def heartbeat_loop():
    while True:
        time.sleep(10)
        try:
            def heartbeat(doc):
                consumers = doc.setdefault("consumers", {})
                for entry in consumers.values():
                    if isinstance(entry, dict) and entry.get("state") == "online":
                        entry["heartbeatAt"] = now_ms()

            PERSONAL_STATE.update(heartbeat)
        except Exception:
            pass


def main():
    seen = load_seen()
    log("bridge starting")
    if not OWNER_OPEN_ID:
        log("no FEISHU_OWNER_OPEN_ID or bridge-config.json ownerOpenId; incoming messages will be skipped")
    if not OWNER_CHAT_ID:
        log("no FEISHU_OWNER_CHAT_ID or bridge-config.json ownerChatId; sweep disabled")
    log(
        "personal config: "
        f"watch={PERSONAL_CONFIG['personal_watch']['enabled']} "
        f"poll={PERSONAL_CONFIG['personal_watch']['poll_seconds']}s "
        f"autoSend={PERSONAL_CONFIG['auto_send']['enabled']} "
        f"dryRun={PERSONAL_CONFIG['auto_send']['dry_run']} "
        f"drafts={PERSONAL_CONFIG['draft_store']}"
    )
    threading.Thread(target=sweep_loop, args=(seen,), daemon=True).start()
    threading.Thread(target=personal_watch_thread, daemon=True).start()
    threading.Thread(target=heartbeat_loop, daemon=True).start()
    threading.Thread(
        target=consumer_loop, args=("reaction", REACTION_EVENT_KEY, reaction_handler, seen), daemon=True
    ).start()
    # Receive runs in the foreground thread; it reconnects on its own.
    consumer_loop("receive", EVENT_KEY, receive_handler, seen)


if __name__ == "__main__":
    main()
