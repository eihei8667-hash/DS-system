"""Private, loopback-only adapter for an existing Linux WeChat desktop session."""

import hashlib
import hmac
import json
import os
import re
import stat
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

PROTOCOL = "wechat-personal-atspi-v1"
ALIAS = re.compile(r"[A-Za-z0-9_-]{1,64}")
TIME_LABEL = re.compile(r"(?:(?:今天|昨天|Today|Yesterday)\s*)?\d{1,2}:\d{2}")
ATTACHMENTS = {
    "Image": "image", "Photo": "image", "图片": "image", "Animated Stickers": "sticker",
    "Stickers": "sticker", "语音": "voice", "视频": "video", "文件": "file"
}


class Unavailable(Exception):
    def __init__(self, code):
        self.code = code


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False).encode("utf-8")).hexdigest()


def visible(node, state):
    return node.getState().contains(state)


def children(node, limit=500):
    return [node.getChildAtIndex(index) for index in range(min(node.childCount, limit))]


def walk(root):
    pending = [root]
    for _ in range(2500):
        if not pending:
            break
        node = pending.pop()
        if node:
            yield node
            pending.extend(reversed(children(node, 150)))


def unique(nodes, code):
    if len(nodes) != 1:
        raise Unavailable(code)
    return nodes[0]


def same_row(label, title):
    return label == title or any(label.startswith(title + separator) for separator in (" ", "\n", "\u3000"))


class Desktop:
    def __init__(self, api):
        self.api = api

    def app(self):
        apps = children(self.api.Registry.getDesktop(0))
        return unique([node for node in apps if node and node.name in ("WeChat", "微信", "wechat")],
                      "DESKTOP_UNAVAILABLE")

    def locate(self, title):
        api = self.api
        nodes = [node for node in walk(self.app()) if visible(node, api.STATE_SHOWING)]
        chats = unique([node for node in nodes if node.name == "Chats" and node.getRoleName() == "list"],
                       "CHAT_UNAVAILABLE")
        rows = [(index, node) for index, node in enumerate(children(chats))
                if node and same_row(node.name or "", title) and visible(node, api.STATE_SHOWING)]
        index, row = unique(rows, "CHAT_UNAVAILABLE")
        selected = [node for node in children(chats) if node and visible(node, api.STATE_SELECTED)]
        pane = [node for node in nodes if node.name == "Messages" and node.getRoleName() == "list"]
        composers = [node for node in nodes if node.name == title and node.getRoleName() == "text"
                     and visible(node, api.STATE_EDITABLE)]
        buttons = [node for node in nodes if node.name in ("发送", "Send") and node.getRoleName() == "push button"]
        verified = len(selected) == 1 and selected[0] == row and len(pane) == 1 and len(composers) == 1
        return chats, index, row, verified, pane, composers, buttons

    def switch(self, title):
        chats, index, row, verified, *_ = self.locate(title)
        if verified:
            return
        action = None
        try:
            action = row.queryAction()
        except NotImplementedError:
            pass
        if action is None or not perform(action, ("click", "activate", "press")):
            try:
                if not chats.querySelection().selectChild(index):
                    raise Unavailable("CHAT_UNAVAILABLE")
            except NotImplementedError:
                raise Unavailable("CHAT_UNAVAILABLE") from None
        for _ in range(8):
            time.sleep(0.25)
            if self.locate(title)[3]:
                time.sleep(0.35)
                if self.locate(title)[3]:
                    return
        raise Unavailable("PANE_STALE")

    def snapshot(self, title):
        current = self.locate(title)
        if not current[3]:
            raise Unavailable("PANE_STALE")
        pane = current[4][0]
        area = pane.queryComponent().getExtents(self.api.DESKTOP_COORDS)
        rows, bytes_used = [], 0
        for node in reversed(children(pane, 500)):
            if not node or not visible(node, self.api.STATE_SHOWING):
                continue
            raw = node.name or ""
            size = len(raw.encode("utf-8"))
            if not raw or size > 4000 or TIME_LABEL.fullmatch(raw.strip()):
                continue
            bounds = node.queryComponent().getExtents(self.api.DESKTOP_COORDS)
            left = bounds.x - area.x
            right = area.x + area.width - bounds.x - bounds.width
            direction = "unknown"
            if area.width >= 150 and bounds.width > 0 and left >= 0 and right >= 0:
                if left < area.width * 0.18 and right - left > area.width * 0.14:
                    direction = "incoming"
                elif right < area.width * 0.18 and left - right > area.width * 0.14:
                    direction = "outgoing"
            kind = ATTACHMENTS.get(raw.strip(), "text")
            text = raw if kind == "text" else ""
            rows.append({"fingerprint": digest([direction, kind, raw]), "direction": direction, "kind": kind, "text": text})
            bytes_used += size + 256
            if len(rows) >= 80 or bytes_used > 78_000:
                break
        if not self.locate(title)[3]:
            raise Unavailable("PANE_STALE")
        return list(reversed(rows))

    def send(self, title, text):
        self.switch(title)
        before = self.snapshot(title)
        selected = self.locate(title)
        if not selected[3]:
            raise Unavailable("PANE_STALE")
        composer = selected[5][0]
        button = unique(selected[6], "COMPOSER_NOT_READY")
        editor = composer.queryEditableText()
        contents = composer.queryText()
        if contents.getText(0, -1):
            raise Unavailable("COMPOSER_NOT_READY")
        if not editor.setTextContents(text):
            raise Unavailable("COMPOSER_NOT_READY")
        try:
            fresh = self.locate(title)
            if not fresh[3] or fresh[5][0] != composer or len(fresh[6]) != 1 or fresh[6][0] != button or contents.getText(0, -1) != text:
                raise Unavailable("PANE_STALE")
        except Exception:
            # Clear only the untouched automation-owned draft in the same verified editor.
            current = self.locate(title)
            if current[3] and current[5][0] == composer and contents.getText(0, -1) == text:
                editor.setTextContents("")
            raise
        # The first action invocation can already send the message, even if the UI fails to answer.
        try:
            if not perform(button.queryAction(), ("click", "press", "activate")):
                return None
            for _ in range(5):
                time.sleep(0.35)
                after = self.snapshot(title)
                if after and after != before and after[-1]["direction"] == "outgoing" and after[-1]["text"] == text:
                    prior = [row["fingerprint"] for row in before[-5:]]
                    preceding = [row["fingerprint"] for row in after[:-1]]
                    if not prior or preceding[-len(prior):] == prior:
                        return digest([title, after[-1]["fingerprint"], time.monotonic_ns()])
        except Exception:
            return None
        return None


def perform(action, allowed):
    for index in range(action.nActions):
        if action.getName(index).lower() in allowed:
            return action.doAction(index)
    return False


def settings():
    token = os.environ.get("DS_WECHAT_PERSONAL_TOKEN", "")
    source = os.environ["DS_WECHAT_PERSONAL_CHATS"]
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size > 16_000:
            raise ValueError("Private chat mapping required")
        chats = json.load(stream)
    if (not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token) or not isinstance(chats, dict)
            or not 1 <= len(chats) <= 12 or len(set(chats.values())) != len(chats)
            or not all(ALIAS.fullmatch(alias) and isinstance(title, str) and title and
                       title == title.strip() and len(title) <= 100 for alias, title in chats.items())):
        raise ValueError("Invalid helper configuration")
    return token, chats


def serve():
    import pyatspi
    token, chats = settings()
    desktop = Desktop(pyatspi)
    allow_writes = os.environ.get("DS_WECHAT_PERSONAL_ALLOW_WRITE") == "1"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def result(self, status, chat="", **data):
            encoded = json.dumps({"protocol": PROTOCOL, "chat": chat, **data}, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(encoded)

        def do_POST(self):
            self.connection.settimeout(3)
            chat = ""
            try:
                if not hmac.compare_digest(self.headers.get("x-wechat-token", ""), token):
                    return self.result(403, ok=False, postAction=False)
                size = int(self.headers.get("Content-Length", 0))
                if not 0 < size <= 5000 or self.headers.get("Transfer-Encoding"):
                    return self.result(400, ok=False, postAction=False)
                body = json.loads(self.rfile.read(size))
                chat = body.get("chat", "")
                if not isinstance(chat, str) or chat not in chats:
                    return self.result(403, ok=False, postAction=False)
                title = chats[chat]
                if self.path == "/v1/snapshot" and set(body) == {"chat"}:
                    desktop.switch(title)
                    return self.result(200, chat, ok=True, verified=True, rows=desktop.snapshot(title))
                if self.path == "/v1/send" and allow_writes and set(body) == {"chat", "text"}:
                    text = body["text"]
                    if isinstance(text, str) and text.strip() and len(text.encode("utf-8")) <= 3500:
                        receipt = desktop.send(title, text)
                        if receipt:
                            return self.result(200, chat, ok=True, verified=True, postAction=True, receipt=receipt)
                        return self.result(503, chat, ok=False, postAction=True)
                return self.result(400, chat, ok=False, postAction=False)
            except Unavailable as error:
                return self.result(409, chat, ok=False, postAction=False, code=error.code)
            except Exception:
                return self.result(503, chat, ok=False, postAction=self.path == "/v1/send")

    port = int(os.environ.get("DS_WECHAT_PERSONAL_PORT", "6201"))
    if not 1024 <= port <= 65535:
        raise ValueError("Invalid local port")
    HTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    serve()
