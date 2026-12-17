"""Offline encoder tests. These never open a socket or send a stream key."""
import contextlib
from fractions import Fraction
import importlib.util
import io
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

MODULE = Path(__file__).resolve().parents[1] / "rynth/cybernetic/broadcast.py"
DEPS = all(importlib.util.find_spec(name) for name in ["av", "PIL", "websocket"])


@unittest.skipUnless(DEPS, "Install the optional broadcast dependencies to run encoder tests")
class BroadcastTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("broadcast", MODULE)
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    def test_secret_never_in_preview_or_command_options(self):
        with TemporaryDirectory() as folder:
            key_file = Path(folder) / "private"
            key_file.write_text("synthetic-temporary-value\n")
            key_file.chmod(0o644)
            with self.assertRaises(ValueError):
                self.mod.key_value(key_file)
            key_file.chmod(0o600)
            self.assertEqual(self.mod.key_value(key_file), "synthetic-temporary-value")
            with patch.object(sys, "argv", ["broadcast", "--preview", "out.mp4", "--key-file", str(key_file)]), \
                    patch.object(self.mod, "Feed") as feed, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    self.mod.main()
                feed.assert_not_called()

    def test_two_views_render_inset_and_promote_fresh_camera(self):
        av = self.mod.av
        primary = av.VideoFrame.from_image(self.mod.Image.new("RGB", (1280, 720), "red"))
        second = av.VideoFrame.from_image(self.mod.Image.new("RGB", (640, 360), "blue"))
        with patch.object(self.mod.threading.Thread, "start"):
            feed = self.mod.TwoViews(8770, 8771, ("Holtburg", "Sanamar"))
        feed.cameras = [SimpleNamespace(latest=(1, primary), stats={"level": 19}),
                        SimpleNamespace(latest=(4, second), stats={"level": 13})]
        main, inset = feed.views(4.5)
        overlay = self.mod.Overlay()
        picture = overlay.paint(main[0][1], main[1], main[2], inset).to_image()
        self.assertGreater(picture.getpixel((900, 150))[2], 230)
        self.assertGreater(picture.getpixel((600, 150))[0], 230)
        self.assertEqual([view[2] for view in feed.views(5.1)], ["Sanamar"])
        main, = feed.views(5.1)
        solo = overlay.paint(main[0][1], main[1], main[2]).to_image()
        self.assertEqual(solo.size, (1280, 720))
        self.assertGreater(solo.getpixel((600, 150))[2], 230)
        self.assertEqual(feed.views(8.1), [])

    def test_single_camera_reconnects_only_to_selected_port(self):
        # Run the listener synchronously with a simulated disconnect.
        with patch.object(self.mod.threading.Thread, "start") as start:
            group = self.mod.CameraGroup(8770, None, ("First", "Second"))
            start.assert_called_once()
        self.assertEqual(group.titles, ("First",))
        self.assertEqual(group.cameras, [None])
        picture = SimpleNamespace(latest=(100, object()), stats={"hp": 12},
                                  ended=SimpleNamespace(is_set=lambda: True), close=lambda: None)
        def wait(delay):
            if delay == .25:
                self.assertEqual(group.views(100.5)[0][2], "First")
                self.assertEqual(group.views(104), [])
            if delay == 1:
                group.ended.set()
            return False
        with patch.object(group.ended, "wait", side_effect=wait), \
                patch.object(self.mod, "Feed", side_effect=[ConnectionError(), picture]) as connect:
            group.connect(0, 8770)
        self.assertEqual([call.args[0] for call in connect.call_args_list], [8770, 8770])
        self.assertIsNone(group.latest)

    def test_bounded_youtube_uses_one_reconnecting_camera_without_a_second_port(self):
        argv = ["broadcast", "--youtube", "--seconds", "45", "--title", "First", "--port", "8772"]
        with patch.object(sys, "argv", argv), patch.object(self.mod, "key_value", return_value="test"), \
                patch.object(self.mod, "publish") as publish, patch.object(self.mod, "Feed") as direct, \
                patch.object(self.mod, "CameraGroup") as group:
            self.mod.main()
            direct.assert_not_called()
            group.assert_called_once_with(8772, None, ("First", "Second"))
            self.assertIs(publish.call_args.args[0], group.return_value)
            self.assertEqual(publish.call_args.args[2], 45)
            group.return_value.close.assert_called_once()

    def test_reject_same_port_or_unsafe_label_before_connecting(self):
        for options in (["--inset-port", "8770"], ["--title", "private/message"],
                        ["--focus", "--inset-port", "8772"]):
            with patch.object(sys, "argv", ["broadcast", "--youtube", *options]), \
                    patch.object(self.mod, "key_value") as key, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    self.mod.main()
                key.assert_not_called()

    def test_focus_remuxes_only_the_native_game_frames_and_silence(self):
        av = self.mod.av
        def camera(width, height):
            codec = av.CodecContext.create("libx264", "w")
            codec.width, codec.height, codec.pix_fmt = width, height, "yuv420p"
            codec.time_base = Fraction(1, 60)
            codec.thread_count = 1
            codec.options = {"preset": "ultrafast", "tune": "zerolatency"}
            frame = av.VideoFrame.from_image(self.mod.Image.new("RGB", (width, height), "red"))
            packets = []
            for index in range(6):
                frame.pts = index
                for packet in codec.encode(frame):
                    packets.append(bytes([int(packet.is_keyframe)]) + bytes(packet))
            return packets
        with TemporaryDirectory() as folder, patch.object(self.mod, "create_connection") as connect:
            ws = connect.return_value
            clock = [100.0]
            def recv():
                clock[0] += 1 / 60
                return next(messages)
            ws.recv.side_effect = recv
            filename = str(Path(folder) / "preview.mp4")
            messages = iter([*camera(1280, 720), b""])
            with self.assertRaises(ValueError):
                self.mod.focused(8770, filename, 3, False)
            self.assertFalse(Path(filename).exists())
            ws.close.assert_called_once()
            messages = iter(['{"level":34}', *camera(1920, 1080), b""])
            with patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]):
                self.mod.focused(8770, filename, 3, False)
            self.assertEqual(connect.call_args.args[0], "ws://127.0.0.1:8770/watch")
            self.assertEqual(connect.call_args.kwargs["redirect_limit"], 0)
            with av.open(filename) as result:
                self.assertEqual(result.streams.audio[0].codec_context.name, "aac")
                frames = list(result.decode(video=0))
                self.assertEqual(len(frames), 6)
                self.assertAlmostEqual(frames[-1].time, 5 / 60, delta=.002)
                self.assertEqual((frames[0].width, frames[0].height), (1920, 1080))
                self.assertGreater(frames[0].to_image().getpixel((50, 980))[0], 240)

    def test_live_retry_uses_original_stop_time_and_hides_destination(self):
        clock = [100]
        def wait(delay):
            clock[0] += delay
            return False
        feed = SimpleNamespace(latest=(100, None), ended=SimpleNamespace(is_set=lambda: False, wait=wait))
        log = io.StringIO()
        with patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(self.mod, "encode", side_effect=[BrokenPipeError("private-output"), None]) as encode, \
                contextlib.redirect_stdout(log):
            self.mod.publish(feed, "private-output", 60)
        self.assertNotIn("private-output", log.getvalue())
        self.assertEqual(clock[0], 103)
        self.assertEqual([call.kwargs["stop_at"] for call in encode.call_args_list], [160, 160])
        with patch.object(self.mod.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(self.mod, "encode", side_effect=ConnectionError()) as encode, \
                contextlib.redirect_stdout(log):
            self.mod.publish(feed, "private-output", 2)
            self.assertEqual(encode.call_count, 1)
            with self.assertRaises(ConnectionError):
                self.mod.publish(feed, "private-output", None)
            self.assertEqual(encode.call_count, 5)

    def test_preview_decodes_with_picture_overlay_and_silent_audio(self):
        with TemporaryDirectory() as folder:
            filename = str(Path(folder) / "preview.mp4")
            av = self.mod.av
            frame = av.VideoFrame.from_image(self.mod.Image.new("RGB", (1280, 720), "white"))
            feed = SimpleNamespace(latest=(time.monotonic(), frame), ended=threading.Event(),
                                   stats={"xp": 100, "seconds": 10, "action": "Combat", "state": "work"})
            self.mod.encode(feed, filename, 1, False)
            with av.open(filename) as result:
                self.assertEqual(result.streams.video[0].codec_context.name, "h264")
                self.assertEqual(result.streams.audio[0].codec_context.name, "aac")
                frames = list(result.decode(video=0))
                self.assertGreater(len(frames), 5)
                image = frames[0].to_image()
                self.assertEqual(image.size, (1280, 720))
                self.assertGreater(image.getpixel((100, 100))[0], 200)
                self.assertLess(image.getpixel((50, 685))[0], 100)


if __name__ == "__main__":
    unittest.main()
