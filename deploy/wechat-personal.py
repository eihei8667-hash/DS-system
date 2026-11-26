"""Private, loopback-only adapter for an existing Linux WeChat desktop session."""

import base64
import codecs
import hashlib
import hmac
import io
import json
import os
import re
import select
import stat
import subprocess
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

PROTOCOL = "wechat-personal-atspi-v1"
ALIAS = re.compile(r"[A-Za-z0-9_-]{1,64}")
TIME_LABEL = re.compile(r"(?:(?:今天|昨天|Today|Yesterday)\s*)?\d{1,2}:\d{2}")
ATTACHMENTS = {
    "Image": "image", "Photo": "image", "图片": "image", "Animated Stickers": "sticker",
    "Stickers": "sticker", "语音": "voice", "视频": "video", "文件": "file"
}
DEFAULT_SELECTORS = {
    "apps": ["WeChat", "微信", "wechat"],
    "chats": ["Chats", "会话", "聊天"],
    "messages": ["Messages", "消息", "聊天记录"],
    "send": ["发送", "Send"],
}
ASSET_SUFFIXES = {
    "image": {".png", ".jpg", ".jpeg", ".webp", ".gif"},
    "sticker": {".png", ".jpg", ".jpeg", ".webp", ".gif"},
    "voice": {".ogg", ".mp3", ".wav", ".m4a", ".silk", ".amr"},
    "file": None,
}
FILE_ATTRIBUTES = ("uri", "file-uri", "file-path")
MAX_ORIGINAL_BYTES = 4 * 1024 * 1024
MAX_TEXT_BYTES = 8000
MAX_NOTE_LENGTH = 1200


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


def attributes(node):
    try:
        return dict(item.split(":", 1) for item in node.getAttributes() if ":" in item)
    except Exception:
        return {}


def identifies(node, names):
    if node.name in names:
        return True
    try:
        if node.get_accessible_id() in names:
            return True
    except Exception:
        pass
    props = attributes(node)
    return any(props.get(key) in names for key in ("id", "accessible-id", "automation-id", "object-name"))


def selector_profile(custom):
    if not isinstance(custom, dict) or set(custom) - set(DEFAULT_SELECTORS):
        raise ValueError("Invalid selector profile")
    result = {**DEFAULT_SELECTORS, **custom}
    for names in result.values():
        if (not isinstance(names, list) or not 1 <= len(names) <= 12 or
                any(not isinstance(name, str) or not name or len(name) > 100 for name in names)):
            raise ValueError("Invalid selector names")
    return result


def message_kind(role, raw, props):
    marker = raw.strip()
    if marker in ATTACHMENTS:
        return ATTACHMENTS[marker]
    kind = props.get("media-type") or props.get("message-type")
    if kind in ASSET_SUFFIXES:
        return kind
    if role == "image":
        return "image"
    if role in ("push button", "button", "link", "list item"):
        if re.fullmatch(r"(?:语音|Voice message)[ ：:]*(?:\d{1,3}(?:\s*秒|s|\")?)?", marker, re.I):
            return "voice"
        if re.match(r"^(?:文件|File)[：:\n]\s*\S", marker):
            return "file"
    return "text"


def client_files(props):
    for key in FILE_ATTRIBUTES:
        value = props.get(key, "")
        if not value or len(value) > 2048 or any(ord(char) < 32 for char in value):
            continue
        try:
            if value.startswith("/"):
                path = Path(value)
            else:
                url = urlsplit(value)
                if url.scheme != "file" or url.netloc or url.query or url.fragment:
                    continue
                path = Path(unquote(url.path, errors="strict"))
            if path.is_absolute() and ".." not in path.parts and "\x00" not in str(path):
                yield path
        except (ValueError, UnicodeError):
            continue


def anonymous_identity(props):
    message_id = props.get("message-id", "")
    if message_id.strip() and len(message_id) <= 128:
        return ["id", message_id]
    paths = sorted(set(map(str, client_files(props))))
    return ["file", paths[0]] if len(paths) == 1 else None


def read_media_file(alias_fd, relative):
    with ExitStack() as folders:
        for part in relative.parts[:-1]:
            alias_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=alias_fd)
            folders.callback(os.close, alias_fd)
        fd = os.open(relative.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=alias_fd)
        folders.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= MAX_ORIGINAL_BYTES:
            return None
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(MAX_ORIGINAL_BYTES + 1)
        return data if len(data) == info.st_size else None


def local_transcript(executable, suffix, data):
    try:
        with TemporaryDirectory(prefix="ds-wechat-asr-") as directory:
            source = Path(directory) / ("input" + suffix)
            source.write_bytes(data)
            deadline = time.monotonic() + 12
            with subprocess.Popen([executable, str(source)], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
                try:
                    output = bytearray()
                    while len(output) <= MAX_TEXT_BYTES:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
                            return None
                        chunk = os.read(process.stdout.fileno(), MAX_TEXT_BYTES + 1 - len(output))
                        if not chunk:
                            if process.wait(timeout=max(0, deadline - time.monotonic())) == 0:
                                return output.decode("utf-8").strip()[:MAX_NOTE_LENGTH]
                            return None
                        output.extend(chunk)
                finally:
                    if process.poll() is None:
                        process.kill()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        pass
    return None


class Desktop:
    def __init__(self, api, selectors=None, media_root=None, capture=False, asr=None):
        self.api = api
        self.selectors = selector_profile(selectors or {})
        self.media_root = media_root
        self.capture = capture
        self.asr = asr

    def app(self):
        apps = children(self.api.Registry.getDesktop(0))
        return unique([node for node in apps if node and identifies(node, self.selectors["apps"])],
                      "DESKTOP_UNAVAILABLE")

    def locate(self, title):
        api = self.api
        nodes = [node for node in walk(self.app()) if visible(node, api.STATE_SHOWING)]
        list_roles = ("list", "list box", "tree", "tree table", "table")
        chats = unique([node for node in nodes if node.getRoleName() in list_roles and
                        identifies(node, self.selectors["chats"])],
                       "CHAT_UNAVAILABLE")
        rows = [(index, node) for index, node in enumerate(children(chats))
                if node and same_row(node.name or "", title) and visible(node, api.STATE_SHOWING)]
        index, row = unique(rows, "CHAT_UNAVAILABLE")
        selected = [node for node in children(chats) if node and visible(node, api.STATE_SELECTED)]
        pane = [node for node in nodes if node.getRoleName() in list_roles and identifies(node, self.selectors["messages"])]
        composers = [node for node in nodes if node.name == title and node.getRoleName() == "text"
                     and visible(node, api.STATE_EDITABLE)]
        buttons = [node for node in nodes if node.getRoleName() in ("push button", "button") and
                   identifies(node, self.selectors["send"])]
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

    def snapshot(self, title, include_nodes=False):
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
            if size > 4000 or TIME_LABEL.fullmatch(raw.strip()):
                continue
            props = attributes(node)
            kind = message_kind(node.getRoleName(), raw, props)
            if not raw and kind == "text":
                continue
            identity = anonymous_identity(props) if not raw else None
            try:
                bounds = node.queryComponent().getExtents(self.api.DESKTOP_COORDS)
            except NotImplementedError:
                if raw:
                    raise
                continue
            left = bounds.x - area.x
            right = area.x + area.width - bounds.x - bounds.width
            direction = "unknown"
            if area.width >= 150 and bounds.width > 0 and left >= 0 and right >= 0:
                if left < area.width * 0.18 and right - left > area.width * 0.14:
                    direction = "incoming"
                elif right < area.width * 0.18 and left - right > area.width * 0.14:
                    direction = "outgoing"
            text = raw if kind == "text" else ""
            fingerprint = digest([direction, kind, raw] + ([identity] if identity is not None else []))
            row = {"fingerprint": fingerprint, "direction": direction, "kind": kind, "text": text}
            rows.append((row, node, bounds, area, props, bool(raw or identity)) if include_nodes else row)
            bytes_used += size + 256
            if len(rows) >= 80 or bytes_used > 78_000:
                break
        if not self.locate(title)[3]:
            raise Unavailable("PANE_STALE")
        return list(reversed(rows))

    def media(self, alias, title, fingerprint, include_text=False):
        self.switch(title)
        rows = self.snapshot(title, include_nodes=True)
        row, node, bounds, area, props, identifiable = unique(
            [entry for entry in rows if entry[0]["fingerprint"] == fingerprint], "MEDIA_ROW_UNVERIFIED")
        kind = row["kind"]
        if not identifiable or row["direction"] != "incoming" or kind not in ASSET_SUFFIXES:
            raise Unavailable("MEDIA_ROW_UNVERIFIED")
        result = self.original(alias, fingerprint, kind, props, include_text)
        if result is None and self.capture and kind in ("image", "sticker"):
            result = self.crop(title, node, bounds, area)
        if not self.locate(title)[3]:
            raise Unavailable("PANE_STALE")
        return {"kind": kind, **(result or {"unavailable": "ORIGINAL_NOT_EXPOSED"})}

    def original(self, alias, fingerprint, kind, props, include_text=False):
        if not self.media_root or not ALIAS.fullmatch(alias) or not re.fullmatch(r"[a-f0-9]{64}", fingerprint):
            return None
        alias_folder = self.media_root / alias
        allowed = ASSET_SUFFIXES[kind]
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        try:
            with ExitStack() as resources:
                root_fd = os.open(self.media_root, flags)
                resources.callback(os.close, root_fd)
                if os.fstat(root_fd).st_mode & 0o077:
                    return None
                alias_fd = os.open(alias, flags, dir_fd=root_fd)
                resources.callback(os.close, alias_fd)
                candidates = {Path(name) for name in os.listdir(alias_fd) if name.startswith(fingerprint + ".")}
                candidates.update(path.relative_to(alias_folder) for path in client_files(props)
                                  if path != alias_folder and path.is_relative_to(alias_folder))
                chosen = None
                for path in candidates:
                    suffix = path.suffix.lower()
                    if allowed is not None and suffix not in allowed:
                        continue
                    try:
                        data = read_media_file(alias_fd, path)
                    except OSError:
                        continue
                    if data is None:
                        continue
                    if chosen is not None:
                        return None
                    chosen = (data, suffix)
        except OSError:
            return None
        if chosen is None:
            return None
        data, suffix = chosen
        result = {"source": "original", "data": base64.b64encode(data).decode("ascii")}
        if include_text and kind == "file" and suffix in (".txt", ".md", ".csv"):
            try:
                decoder = codecs.getincrementaldecoder("utf-8")()
                result["note"] = decoder.decode(data[:MAX_TEXT_BYTES], final=len(data) <= MAX_TEXT_BYTES)[:MAX_NOTE_LENGTH]
            except UnicodeDecodeError:
                pass
        if include_text and kind == "voice" and self.asr:
            note = local_transcript(self.asr, suffix, data)
            if note:
                result["note"] = note
        return result

    def crop(self, title, node, bounds, area):
        from PIL import ImageGrab
        x, y, width, height = bounds.x, bounds.y, bounds.width, bounds.height
        current = self.locate(title)
        if (not current[3] or not self.active_bubble(node, current[4][0], bounds) or
                min(x, y) < 0 or not 8 <= width <= 800 or not 8 <= height <= 800 or
                x < area.x or y < area.y or x + width > area.x + area.width or y + height > area.y + area.height):
            return None
        image = ImageGrab.grab(bbox=(x, y, x + width, y + height))
        current = self.locate(title)
        if not current[3] or not self.active_bubble(node, current[4][0], bounds):
            return None
        buffer = io.BytesIO()
        image.save(buffer, "PNG")
        data = buffer.getvalue()
        if len(data) > 3 * 1024 * 1024:
            return None
        return {"source": "screen-crop", "data": base64.b64encode(data).decode("ascii")}

    def active_bubble(self, node, pane, bounds):
        api = self.api
        if node.get_parent() != pane or not visible(node, api.STATE_SHOWING):
            return False
        current = node.queryComponent().getExtents(api.DESKTOP_COORDS)
        if (current.x, current.y, current.width, current.height) != (bounds.x, bounds.y, bounds.width, bounds.height):
            return False
        for _ in range(24):
            if not pane:
                break
            if pane.getRoleName() in ("frame", "window"):
                return visible(pane, api.STATE_ACTIVE)
            pane = pane.get_parent()
        return False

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
        input_config = json.load(stream)
    profile = input_config if isinstance(input_config, dict) and isinstance(input_config.get("chats"), dict) else {}
    chats = profile.get("chats", input_config)
    if (not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token) or not isinstance(chats, dict)
            or not 1 <= len(chats) <= 12 or len(set(chats.values())) != len(chats)
            or not all(ALIAS.fullmatch(alias) and isinstance(title, str) and title and
                       title == title.strip() and len(title) <= 100 for alias, title in chats.items())):
        raise ValueError("Invalid helper configuration")
    media_root = os.environ.get("DS_WECHAT_PERSONAL_MEDIA_DIR")
    root = Path(media_root).resolve(strict=True) if media_root else None
    if root and (not root.is_dir() or root.stat().st_mode & 0o077):
        raise ValueError("Private media directory required")
    asr = os.environ.get("DS_WECHAT_PERSONAL_ASR")
    if asr and (not Path(asr).is_absolute() or not os.access(asr, os.X_OK)):
        raise ValueError("Local ASR executable required")
    return token, chats, profile.get("selectors"), root, os.environ.get("DS_WECHAT_PERSONAL_CAPTURE") == "1", asr


def serve():
    import pyatspi
    token, chats, selectors, root, capture, asr = settings()
    desktop = Desktop(pyatspi, selectors, root, capture, asr)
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
                fingerprint = body.get("fingerprint")
                include_text = body.get("includeText", False)
                if (self.path == "/v1/media" and set(body) <= {"chat", "fingerprint", "includeText"} and
                        isinstance(fingerprint, str) and re.fullmatch(r"[a-f0-9]{64}", fingerprint) and
                        isinstance(include_text, bool)):
                    return self.result(200, chat, ok=True, verified=True,
                                       asset=desktop.media(chat, title, fingerprint, include_text))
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
