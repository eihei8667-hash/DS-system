import base64
import importlib.util
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch


source = Path(__file__).resolve().parents[1] / "deploy" / "wechat-personal.py"
spec = importlib.util.spec_from_file_location("wechat_personal", source)
wechat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wechat)


class Node:
    def __init__(self, role, name="", *, control_id="", props=None, states=(), nodes=(), width=400):
        self.role = role
        self.name = name
        self.control_id = control_id
        self.props = props or {}
        self.states = {"showing", *states}
        self.nodes = list(nodes)
        self.childCount = len(nodes)
        self.width = width
        self.parent = None
        for node in self.nodes:
            node.parent = self

    def getChildAtIndex(self, index):
        return self.nodes[index]

    def getState(self):
        return SimpleNamespace(contains=self.states.__contains__)

    def getRoleName(self):
        return self.role

    def get_accessible_id(self):
        return self.control_id

    def getAttributes(self):
        return [f"{key}:{value}" for key, value in self.props.items()]

    def queryComponent(self):
        return SimpleNamespace(getExtents=lambda _: SimpleNamespace(x=0, y=40, width=self.width, height=50))

    def get_parent(self):
        return self.parent


def desktop_fixture(rows, *, active=True):
    title = "合成会话"
    chats = Node("list", "改名的列表", control_id="chat-ids", nodes=[Node("list item", title, states=["selected"])])
    pane = Node("list", "改名的消息区", props={"automation-id": "bubble-ids"}, nodes=rows)
    editor = Node("text", title, states=["editable"])
    button = Node("button", "改名的发送", control_id="send-id")
    frame = Node("frame", nodes=[chats, pane, editor, button], states=["active"] if active else [])
    unrelated_window = Node("frame", states=["active"])
    app = Node("application", "改名的客户端", control_id="app-id", nodes=[frame, unrelated_window])
    desktop = Node("desktop", nodes=[app])
    api = SimpleNamespace(Registry=SimpleNamespace(getDesktop=lambda _: desktop), DESKTOP_COORDS=0,
                          STATE_SHOWING="showing", STATE_SELECTED="selected", STATE_EDITABLE="editable",
                          STATE_ACTIVE="active")
    selectors = {"apps": ["app-id"], "chats": ["chat-ids"], "messages": ["bubble-ids"], "send": ["send-id"]}
    return wechat.Desktop(api, selectors=selectors), title, pane


class DesktopRowsTests(unittest.TestCase):
    def test_custom_ids_and_anonymous_media_preserve_text_and_message_identity(self):
        text = "  **原文**\n尾巴  "
        image = Node("image", props={"message-id": "image-1"}, width=100)
        attachment = Node("list item", props={"media-type": "file", "message-id": "file-2"}, width=100)
        desktop, title, _ = desktop_fixture([Node("list item", text, width=100), image, attachment, Node("label")])
        selected = desktop.locate(title)
        self.assertTrue(selected[3])
        self.assertEqual(len(selected[6]), 1)
        first, picture, document = desktop.snapshot(title)
        self.assertEqual(first["text"], text)
        self.assertEqual(first["fingerprint"], wechat.digest(["incoming", "text", text]))
        self.assertEqual((picture["kind"], document["kind"]), ("image", "file"))
        self.assertNotEqual(picture["fingerprint"], document["fingerprint"])
        with patch.object(desktop, "original", return_value={"source": "original"}) as original:
            self.assertEqual(desktop.media("fixture", title, picture["fingerprint"])["source"], "original")
            original.assert_called_once_with("fixture", picture["fingerprint"], "image", image.props, False)

    def test_ambiguous_or_unidentified_rows_never_read_an_attachment(self):
        image = Node("image", width=100)
        duplicate = [Node("image", props={"message-id": "duplicate"}, width=100) for _ in range(2)]
        desktop, title, _ = desktop_fixture([image, *duplicate])
        rows = desktop.snapshot(title)
        self.assertEqual(rows[1]["fingerprint"], rows[2]["fingerprint"])
        with patch.object(desktop, "original") as original:
            for row in rows:
                with self.assertRaises(wechat.Unavailable) as error:
                    desktop.media("fixture", title, row["fingerprint"])
                self.assertEqual(error.exception.code, "MEDIA_ROW_UNVERIFIED")
            original.assert_not_called()

    def test_screen_crop_requires_the_bubbles_own_window_to_be_active(self):
        image = Node("image", "Image", width=100)
        desktop, _, pane = desktop_fixture([image], active=False)
        bounds = image.queryComponent().getExtents(0)
        self.assertFalse(desktop.active_bubble(image, pane, bounds))
        pane.parent.states.add("active")
        self.assertTrue(desktop.active_bubble(image, pane, bounds))
        image.width += 1
        self.assertFalse(desktop.active_bubble(image, pane, bounds))


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux directory descriptors and pipes")
class LinuxMediaTests(unittest.TestCase):
    def test_originals_stay_in_the_verified_alias_directory(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            alpha, beta = root / "alpha", root / "beta"
            alpha.mkdir()
            beta.mkdir()
            (alpha / "nested").mkdir()
            own = alpha / "nested" / "name with spaces.txt"
            other = beta / "original.txt"
            linked_source = beta / "linked-source.txt"
            own.write_bytes(b"  fixture\n text ")
            other.write_bytes(b"other conversation")
            linked_source.write_bytes(b"linked content")
            (alpha / "link.txt").symlink_to(other)
            (alpha / "redirect").symlink_to(beta, target_is_directory=True)
            (root / "linked-chat").symlink_to(beta, target_is_directory=True)
            os.link(linked_source, alpha / "hard.txt")
            desktop = wechat.Desktop(None, media_root=root)
            fingerprint = "a" * 64
            props = {"file-uri": own.as_uri(), "file-path": str(own)}
            result = desktop.original("alpha", fingerprint, "file", props, include_text=True)
            self.assertEqual(result["note"], "  fixture\n text ")
            self.assertEqual(base64.b64decode(result["data"]), own.read_bytes())
            self.assertNotIn("note", desktop.original("alpha", fingerprint, "file", props))
            self.assertEqual(desktop.original("beta", fingerprint, "file", {"file-uri": other.as_uri()})["source"],
                             "original")
            for path in (other, alpha / "link.txt", alpha / "redirect" / "original.txt", alpha / "hard.txt",
                         alpha / ".." / "beta" / "original.txt"):
                with self.subTest(path=path):
                    self.assertIsNone(desktop.original("alpha", fingerprint, "file", {"file-uri": path.as_uri()}))
            self.assertIsNone(desktop.original("linked-chat", fingerprint, "file", {
                "file-path": str(root / "linked-chat" / "original.txt")
            }))
            (alpha / (fingerprint + ".txt")).write_bytes(b"a separate staged file")
            self.assertEqual(desktop.original("alpha", fingerprint, "file", {})["source"], "original")
            self.assertIsNone(desktop.original("alpha", fingerprint, "file", props))

    def test_asr_uses_verified_bytes_and_bounds_utf8_output(self):
        with TemporaryDirectory() as directory:
            script = Path(directory) / "asr-fixture"
            for code, expected in (
                ("assert Path(sys.argv[1]).suffix == '.wav'\n"
                 "assert Path(sys.argv[1]).read_bytes() == b'audio'\n"
                 "sys.stdout.buffer.write(bytes.fromhex('e9b1bc0a'))\n", "鱼"),
                ("sys.stdout.buffer.write(b'x' * 16000)\n", None),
                ("sys.stdout.buffer.write(bytes([255]))\n", None),
            ):
                script.write_text(f"#!{sys.executable}\nfrom pathlib import Path\nimport sys\n{code}", encoding="utf-8")
                script.chmod(0o700)
                self.assertEqual(wechat.local_transcript(str(script), ".wav", b"audio"), expected)
