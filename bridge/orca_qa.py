#!/usr/bin/env python3
"""orca-qa：把一条「系统问题」交给本地 Orca 值班会话，等答案并打印结构化结果。

用法:
  orca-qa --question "抽检包和人工质检有什么区别" [--asker 张三] [--source 私聊] [--timeout 240]
  orca-qa -q "..." --json

输出（默认）：答案文本到 stdout；错误到 stderr，退出码非 0。
输出（--json）：{"ok": true, "answer": ..., "confidence": "high|medium|low",
  "confidence_reason": ..., "evidence": [...], "uncertain": bool, "sensitive": bool,
  "relevant": bool, "duration_s": ..., "asker": ..., "source": ...}
兼容旧版纯文本答案：解析失败时按 confidence=low、uncertain=true 返回。
日志：<botHome>/qa/log.jsonl（每条问答一行，不含敏感内容）。

配置：
  - <botHome>/qa/config.json：仅保留必要状态 chat_id / terminal_handle（由本脚本自动创建/维护）
  - <botHome>/feishu/bridge-config.json 的 qa 段：可选 docsRoot / kbSearchCommand /
    instruction / promptFile / domain / example
  - 环境变量：FEISHU_BOT_HOME / FEISHU_QA_BOT / FEISHU_QA_DOCS_ROOT /
    FEISHU_QA_KB_SEARCH_COMMAND / FEISHU_QA_INSTRUCTION / FEISHU_QA_PROMPT_FILE /
    FEISHU_QA_DOMAIN / FEISHU_QA_EXAMPLE / ORCA_CLI_COMMAND
  - 提示词模板占位符：{asker} {source} {question}（默认模板另支持 {domain} {example}
    {example_clause} {kb_step} {docs_step}）
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.realpath(__file__))
HOME = os.environ.get("FEISHU_BOT_HOME") or os.path.dirname(SCRIPT_DIR)
QA_DIR = os.path.join(HOME, "qa")
CONFIG_PATH = os.path.join(QA_DIR, "config.json")
BRIDGE_CONFIG_PATH = os.path.join(HOME, "feishu", "bridge-config.json")
LOG_PATH = os.path.join(QA_DIR, "log.jsonl")

DEFAULT_CHAT_TITLE = "系统问答"
DEFAULT_TERMINAL_TITLE = "ORCA-QA Bridge"

DEFAULT_DOMAIN = "内部系统"
DEFAULT_INSTRUCTION = """你是「系统问答」值班助手，运行在 Orca 里。下面是一位同事咨询{domain}（功能逻辑、数据含义、设计原因或使用方式等）的问题。请只用只读方式查资料后回答：
1) {kb_step}
2) 查相关仓库文档与代码：{docs_step}；需要时用 `orca lark` 读飞书文档（只读）；
3) 只输出一个 JSON 对象（不要 Markdown 代码块、不要额外文字），字段固定为：
{
  "relevant": true,
  "answer": "简洁中文答案，先给结论，再给依据，控制在 300 字以内",
  "confidence": "high",
  "confidence_reason": "一句话说明置信度依据",
  "evidence": ["文档/代码路径或链接"],
  "uncertain": false,
  "sensitive": false
}
规则：
- relevant：是否与{domain}（平台/工具/功能/数据/架构/设计/使用）有关。只要是询问或提到{domain}、平台、工具、数据、架构、功能，{example_clause}，也填 true；只有明确是闲聊、日程、约饭、排期等与系统无关的话题才填 false。
- confidence：依据充分且明确为 high；只有间接依据或需推断为 medium；查不到为 low。
- evidence：列出你实际依据的文档/代码路径或链接；没有就填 []。
- uncertain：查不到或结论不确定时填 true，并在 answer 里明确写「不确定，需要确认」。
- sensitive：涉及权限/安全、生产变更、数据修复或删除、客户数据、事故定责等填 true。
- 不要编造；不要改任何文件或执行写操作；不要客套，不要提内部机制。

提问人：{asker} ｜ 来源：{source}
问题：{question}"""


def load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            doc = json.load(f)
        return doc if isinstance(doc, dict) else {}
    except Exception:
        return {}


STATE_KEYS = ("chat_id", "terminal_handle")


def load_config():
    """Read only the session pointers (chat_id / terminal_handle); everything else is derived."""
    raw = load_json(CONFIG_PATH)
    state = {}
    for key in STATE_KEYS:
        value = raw.get(key)
        if isinstance(value, str) and value.strip():
            state[key] = value.strip()
    return state


def save_config(cfg):
    """Persist only chat_id / terminal_handle; the file is created/maintained automatically."""
    os.makedirs(QA_DIR, exist_ok=True)
    state = {key: cfg[key] for key in STATE_KEYS if isinstance(cfg.get(key), str) and cfg[key].strip()}
    tmp = CONFIG_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)


def qa_option(key, env_names, default=""):
    """Resolve optional prompt tuning from env or <botHome>/feishu/bridge-config.json qa section."""
    for name in env_names:
        value = os.environ.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()
    bridge_qa = (load_json(BRIDGE_CONFIG_PATH) or {}).get("qa")
    if isinstance(bridge_qa, dict):
        camel = {
            "docs_root": "docsRoot",
            "kb_search_command": "kbSearchCommand",
            "instruction": "instruction",
            "prompt_file": "promptFile",
            "domain": "domain",
            "example": "example",
        }.get(key)
        value = bridge_qa.get(camel) if camel else None
        if isinstance(value, str) and value.strip():
            return value.strip()
    return default


def resolve_bot_name():
    value = qa_option("bot", ["FEISHU_QA_BOT"], "")
    if value:
        return value
    bot = load_json(os.path.join(HOME, "bot.json"))
    if isinstance(bot.get("name"), str) and bot["name"].strip():
        return bot["name"].strip()
    return ""


def resolve_orca_binary():
    env = os.environ.get("ORCA_CLI_COMMAND")
    if env and env.strip():
        return env.strip()
    bundled = "/Applications/Orca.app/Contents/Resources/bin/orca"
    return bundled if os.path.exists(bundled) else "orca"


def _resolve_prompt_path(value):
    path = os.path.expanduser(str(value or "").strip())
    if not path:
        return ""
    if not os.path.isabs(path):
        path = os.path.join(HOME, path)
    return os.path.abspath(path)


def _read_prompt_file(value):
    path = _resolve_prompt_path(value)
    if not path:
        return ""
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read().strip()
        return text
    except Exception:
        return ""


def load_instruction_template():
    """Resolve the instruction template: env > bridge-config > generic default."""
    env_instruction = (os.environ.get("FEISHU_QA_INSTRUCTION") or "").strip()
    if env_instruction:
        return env_instruction
    env_file = (os.environ.get("FEISHU_QA_PROMPT_FILE") or "").strip()
    if env_file:
        text = _read_prompt_file(env_file)
        if text:
            return text
    bridge_qa = (load_json(BRIDGE_CONFIG_PATH) or {}).get("qa")
    if isinstance(bridge_qa, dict):
        instruction = bridge_qa.get("instruction")
        if isinstance(instruction, str) and instruction.strip():
            return instruction.strip()
        prompt_file = bridge_qa.get("promptFile")
        if isinstance(prompt_file, str) and prompt_file.strip():
            text = _read_prompt_file(prompt_file)
            if text:
                return text
    return DEFAULT_INSTRUCTION


def render_instruction(template, values):
    """Replace documented {placeholder} tokens without touching other literal braces."""
    text = template or ""
    for key, value in values.items():
        text = text.replace("{" + key + "}", str(value))
    return text


def build_instruction(question, asker, source):
    kb_command = qa_option("kb_search_command", ["FEISHU_QA_KB_SEARCH_COMMAND"], "")
    kb_step = (
        f'先跑知识库检索：{kb_command} "<关键词>"；'
        if kb_command
        else "若本机有知识库检索工具可先检索；没有则直接查文档目录；"
    )
    docs_root = qa_option("docs_root", ["FEISHU_QA_DOCS_ROOT"], "")
    if docs_root:
        docs_step = (
            f"优先查 {docs_root} 下的 requirements/、modules/、decisions/、history/、GLOSSARY.md"
            " 以及各仓库代码/提交"
        )
    else:
        docs_step = "查相关仓库的 requirements/、modules/、decisions/、history/、GLOSSARY.md 以及代码/提交"
    domain = qa_option("domain", ["FEISHU_QA_DOMAIN"], "") or DEFAULT_DOMAIN
    example = qa_option("example", ["FEISHU_QA_EXAMPLE"], "")
    example_clause = f"哪怕只是像「{example}」这样的短名词短语" if example else "哪怕只是短名词短语"
    template = load_instruction_template()
    return render_instruction(template, {
        "kb_step": kb_step,
        "docs_step": docs_step,
        "domain": domain,
        "example": example,
        "example_clause": example_clause,
        "asker": asker,
        "source": source,
        "question": question,
    })

def normalize_confidence(value):
    low = str(value or "").strip().lower()
    return low if low in ("high", "medium", "low") else "low"


def as_bool(value, default=False):
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes"):
            return True
        if low in ("false", "0", "no"):
            return False
    return default


def as_evidence(value):
    if isinstance(value, list):
        out = []
        for item in value:
            if isinstance(item, dict):
                item = item.get("path") or item.get("url") or item.get("title") or ""
            text = str(item).strip()
            if text:
                out.append(text)
        return out
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def parse_structured_answer(raw):
    """Parse the model's JSON answer; fall back to low-confidence plain text."""
    text = (raw or "").strip()
    payload = None
    if text:
        fenced = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
        candidates = []
        if fenced:
            candidates.append(fenced.group(1))
        if "{" in text and "}" in text:
            candidates.append(text[text.find("{"): text.rfind("}") + 1])
        candidates.append(text)
        for candidate in candidates:
            try:
                doc = json.loads(candidate)
            except Exception:
                continue
            if isinstance(doc, dict) and str(doc.get("answer") or "").strip():
                payload = doc
                break
    if payload is None:
        return {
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
        "answer": str(payload.get("answer") or "").strip(),
        "confidence": normalize_confidence(payload.get("confidence")),
        "confidence_reason": str(payload.get("confidence_reason") or "").strip(),
        "evidence": as_evidence(payload.get("evidence")),
        "uncertain": as_bool(payload.get("uncertain"), False),
        "sensitive": as_bool(payload.get("sensitive"), False),
        "relevant": as_bool(payload.get("relevant"), True),
        "structured": True,
    }


def orca_binary(args, timeout=30):
    """Run orca CLI outside any agent session env, return parsed JSON or raise."""
    env = dict(os.environ)
    for key in (
        "ORCA_AGENT_SESSION_ID", "ORCA_STRUCTURED_SESSION", "ORCA_PROVIDER_TREE",
        "CLAUDE_CODE_ENTRYPOINT", "ORCA_CLAUDE_PROFILE_POINTER",
    ):
        env.pop(key, None)
    binary = resolve_orca_binary()
    p = subprocess.run([binary] + args, capture_output=True, text=True, timeout=timeout, env=env)
    out = p.stdout.strip()
    index = out.find("{")
    if index < 0:
        raise RuntimeError(f"orca {' '.join(args[:2])} 无 JSON 输出: {p.stderr.strip()[:300]}")
    try:
        return json.loads(out[index:])
    except Exception as exc:
        raise RuntimeError(f"orca 输出解析失败: {exc}: {out[:300]}")


def find_or_create_terminal(cfg, terminal_title):
    handle = cfg.get("terminal_handle")
    if handle:
        try:
            doc = orca_binary(["terminal", "list", "--json"], timeout=20)
            for term in (doc.get("result") or {}).get("terminals") or []:
                if term.get("handle") == handle and term.get("connected"):
                    return handle
        except Exception:
            pass
    try:
        doc = orca_binary(["terminal", "list", "--json"], timeout=20)
        for term in (doc.get("result") or {}).get("terminals") or []:
            if term.get("title") == terminal_title and term.get("connected"):
                cfg["terminal_handle"] = term["handle"]
                save_config(cfg)
                return term["handle"]
    except Exception:
        pass
    doc = orca_binary([
        "terminal", "create", "--title", terminal_title,
        "--command", "while :; do sleep 3600; done", "--keep-open", "--json",
    ], timeout=30)
    handle = ((doc.get("result") or {}).get("terminal") or {}).get("handle")
    if not handle:
        raise RuntimeError(f"创建 {terminal_title} 终端失败")
    cfg["terminal_handle"] = handle
    save_config(cfg)
    return handle


def find_or_create_chat(cfg, bot_name, chat_title):
    chat_id = cfg.get("chat_id")
    try:
        doc = orca_binary(["bot", "chats", "--bot", bot_name, "--all", "--json"], timeout=20)
        chats = (doc.get("result") or {}).get("chats") or []
        if chat_id:
            for chat in chats:
                if chat.get("id") == chat_id and not chat.get("closed"):
                    return chat_id
        for chat in chats:
            if chat.get("title") == chat_title and not chat.get("closed"):
                cfg["chat_id"] = chat["id"]
                save_config(cfg)
                return chat["id"]
    except Exception:
        pass
    return None


def log_entry(entry):
    try:
        os.makedirs(QA_DIR, exist_ok=True)
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


def main():
    ap = argparse.ArgumentParser(description="把系统问题交给本地 Orca 值班会话并打印结构化答案")
    ap.add_argument("-q", "--question", required=True)
    ap.add_argument("--asker", default="未知")
    ap.add_argument("--source", default="飞书")
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    started = time.time()
    cfg = load_config()
    question = a.question.strip()
    bot_name = resolve_bot_name()
    chat_title = qa_option("chat_title", ["FEISHU_QA_CHAT_TITLE"], DEFAULT_CHAT_TITLE)
    terminal_title = qa_option("terminal_title", ["FEISHU_QA_TERMINAL_TITLE"], DEFAULT_TERMINAL_TITLE)
    if not bot_name:
        print("orca-qa 失败: 未找到 Orca bot 名称（请在 <botHome>/bot.json 或 qa/config.json 的 bot 字段配置）", file=sys.stderr)
        sys.exit(2)
    try:
        term = find_or_create_terminal(cfg, terminal_title)
        chat_id = find_or_create_chat(cfg, bot_name, chat_title)
        body = build_instruction(question, a.asker, a.source)
        args = [
            "orchestration", "send", "--from", term, "--to", f"bot:{bot_name}",
            "--type", "question", "--subject", chat_title, "--body", body, "--full", "--json",
        ]
        if chat_id:
            args[args.index("--type"):args.index("--type")] = ["--chat", chat_id]
        else:
            args[args.index("--type"):args.index("--type")] = ["--chat", "new"]
        doc = orca_binary(args, timeout=30)
        if not doc.get("ok"):
            raise RuntimeError(f"发送失败: {json.dumps(doc.get('error') or doc, ensure_ascii=False)[:300]}")
        message = (doc.get("result") or {}).get("message") or {}
        message_id = message.get("id")
        to_handle = message.get("to_handle") or ""
        if not chat_id and to_handle.startswith("orca_session_id:"):
            cfg["chat_id"] = to_handle.split(":", 1)[1]
            save_config(cfg)
        if not message_id:
            raise RuntimeError("发送未返回 message id")
    except Exception as exc:
        print(f"orca-qa 失败: {exc}", file=sys.stderr)
        sys.exit(2)

    deadline = started + a.timeout
    answer = None
    last_err = None
    while time.time() < deadline:
        time.sleep(2)
        try:
            inbox = orca_binary(["orchestration", "inbox", "--terminal", term, "--full", "--json"], timeout=30)
            messages = (inbox.get("result") or {}).get("messages") or []
            for item in reversed(messages):
                payload = item.get("payload")
                try:
                    parsed = json.loads(payload) if isinstance(payload, str) else (payload or {})
                except Exception:
                    parsed = {}
                if parsed.get("requestId") == message_id and item.get("type") == "status":
                    answer = (item.get("body") or "").strip()
                    break
            if answer:
                break
        except Exception as exc:
            last_err = str(exc)
    duration = round(time.time() - started, 1)
    if answer is None:
        entry = {
            "ts": datetime.datetime.now().isoformat(timespec="seconds"),
            "asker": a.asker, "source": a.source, "question": question,
            "answer": None, "duration_s": duration, "ok": False,
        }
        log_entry(entry)
        print(f"orca-qa 超时（{a.timeout}s）未拿到答案" + (f": {last_err}" if last_err else ""), file=sys.stderr)
        sys.exit(3)

    result = parse_structured_answer(answer)
    entry = {
        "ts": datetime.datetime.now().isoformat(timespec="seconds"),
        "asker": a.asker, "source": a.source, "question": question,
        "duration_s": duration, "ok": True,
        **result,
    }
    log_entry(entry)
    if a.json:
        out = {
            "ok": True,
            "duration_s": duration,
            "asker": a.asker,
            "source": a.source,
            **result,
        }
        print(json.dumps(out, ensure_ascii=False))
    else:
        print(result["answer"])


if __name__ == "__main__":
    main()
