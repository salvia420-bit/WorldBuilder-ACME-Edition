"""Encode the private --watch feed. Publishing requires an explicit --youtube."""
import argparse
from fractions import Fraction
from getpass import getpass
from io import BytesIO
import json
import os
from pathlib import Path
import re
import ssl
import sys
import threading
import time

import av
from PIL import Image, ImageDraw, ImageFont
from websocket import create_connection, WebSocketException, WebSocketTimeoutException

RATE = 30
AUDIO = 44100
WIDTH, HEIGHT = 1280, 720
ENDPOINT = "rtmps://a.rtmps.youtube.com:443/live2/"


class Feed:
    """Decode continuously so a slow output never builds up a queue of old frames."""

    def __init__(self, port, *, small=False):
        self.small = small
        self.socket = create_connection(f"ws://127.0.0.1:{port}/watch", timeout=3,
                                        origin=f"http://127.0.0.1:{port}", redirect_limit=0,
                                        http_no_proxy=["127.0.0.1"])
        self.latest = None
        self.stats = {}
        self.ended = threading.Event()
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        decoder = av.CodecContext.create("vp8", "r")
        decoder.thread_count = 2
        try:
            while not self.ended.is_set():
                try:
                    data = self.socket.recv()
                except WebSocketTimeoutException:
                    continue
                if not data:
                    return
                if isinstance(data, str):
                    if data == "offline":
                        self.latest = None
                    else:
                        self.stats = json.loads(data)
                    continue
                for frame in decoder.decode(av.Packet(data[1:])):
                    size = (frame.width, frame.height)
                    if size != (WIDTH, HEIGHT) and not (self.small and size == (640, 360)):
                        raise ValueError("Unexpected video size")
                    self.latest = (time.monotonic(), frame)
        except (OSError, WebSocketException):
            # A camera can go away mid-read on a character reconnect,
            # or another thread can close the socket during shutdown.
            return
        finally:
            self.ended.set()

    def close(self):
        self.ended.set()
        self.socket.close()
        self.thread.join(timeout=4)


class CameraGroup:
    """Reconnect only the selected game cameras while the encoder keeps time."""

    def __init__(self, port, inset_port, titles):
        ports = (port,) if inset_port is None else (port, inset_port)
        self.titles = titles[:len(ports)]
        self.cameras = [None] * len(ports)
        self.ended = threading.Event()
        self.threads = [threading.Thread(target=self.connect, args=(i, p), daemon=True)
                        for i, p in enumerate(ports)]
        for thread in self.threads:
            thread.start()

    def connect(self, index, port):
        while not self.ended.is_set():
            try:
                camera = Feed(port, small=True)
            except (OSError, WebSocketException):
                self.ended.wait(2)
                continue
            self.cameras[index] = camera
            try:
                while not self.ended.wait(.25) and not camera.ended.is_set():
                    pass
            finally:
                self.cameras[index] = None
                camera.close()
            self.ended.wait(1)

    def views(self, now):
        available = []
        for camera, title in zip(self.cameras, self.titles):
            latest = camera and camera.latest
            if latest and camera.stats and now - latest[0] < 4:
                available.append((latest, camera.stats, title))
        return available

    @property
    def latest(self):
        views = self.views(time.monotonic())
        return views[0][0] if views else None

    @property
    def stats(self):
        views = self.views(time.monotonic())
        return views[0][1] if views else {}

    def close(self):
        self.ended.set()
        for thread in self.threads:
            thread.join(timeout=6)


# Older local launchers can subclass the original two-camera reader.
TwoViews = CameraGroup


def key_value(path):
    if path:
        if path.is_symlink() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid():
            raise ValueError("Key file must be private to its owner")
        key = path.read_text().strip()
    else:
        if not sys.stdin.isatty():
            raise ValueError("A private terminal or --key-file is required")
        key = getpass("YouTube stream key (hidden): ").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{12,128}", key):
        raise ValueError("Invalid stream key format")
    return key


def clock(seconds):
    return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"


class Overlay:
    def __init__(self):
        self.name = ImageFont.truetype("DejaVuSerif.ttf", 24)
        self.label = ImageFont.truetype("DejaVuSans-Bold.ttf", 11)
        self.value = ImageFont.truetype("DejaVuSans-Bold.ttf", 19)
        self.time = ImageFont.truetype("DejaVuSansMono.ttf", 13)

    def paint(self, source, stats, title="Dereth", inset=None):
        if source and (source.width, source.height) != (WIDTH, HEIGHT):
            source = source.reformat(width=WIDTH, height=HEIGHT)
        image = source.to_image() if source else Image.new("RGB", (WIDTH, HEIGHT), "#122722")
        draw = ImageDraw.Draw(image, "RGBA")
        if not source:
            draw.text((640, 360), "Waiting for gameplay", font=self.name, anchor="mm", fill="#f5d08c")
        draw.rectangle((32, 622, 755, 691), fill=(8, 20, 16, 220))
        draw.rectangle((32, 622, 35, 691), fill="#e2ba71")
        draw.text((48, 630), title, font=self.name, fill="#f5d08c")
        draw.text((54, 661), clock(stats.get("seconds", 0)), font=self.time, fill="#bbe9d7")
        active = stats.get("action") if stats.get("state") == "work" else stats.get("state")
        for x, label, value in [
            (177, "LEVEL", stats.get("level")), (246, "HEALTH", stats.get("hp")),
            (331, "EARNED XP", f"{stats.get('xp', 0):,}"), (460, "KILLS", stats.get("kills")),
            (533, "DEATHS", stats.get("deaths")), (619, "ACTIVITY", active),
        ]:
            draw.text((x, 636), label, font=self.label, fill="#d7ceaf")
            draw.text((x, 653), str(value if value is not None else "–")[:12],
                      font=self.value, fill="#a5edc3" if label == "HEALTH" else "#f9f2dc")
        if inset:
            (_, second), info, name = inset
            # Both characters remain visible. Reuse the thumbnail
            # between frames of the lower-rate second camera.
            x, y, w, h = 808, 24, 448, 252
            draw.rectangle((x-3, y-3, x+w+2, y+h+64), fill=(6, 21, 21, 246))
            if second is not getattr(self, "_last", None):
                self._last = second
                self._thumb = second.reformat(width=w, height=h).to_image()
            image.paste(self._thumb, (x, y))
            draw.rectangle((x, y+h, x+w-1, y+h+2), fill="#78dcbf")
            draw.text((x+12, y+h+5), name, font=self.name, fill="#a5edc3")
            action = info.get("action") if info.get("state") == "work" else info.get("state")
            draw.text((x+w-12, y+h+9), str(action or "–")[:14], font=self.value, anchor="ra", fill="#f9f2dc")
            for offset, text in [
                (13, f"LV {info.get('level', '–')}"), (79, f"HP {info.get('hp', '–')}"),
                (152, f"{info.get('xp', 0):,} XP"), (275, f"{info.get('kills', 0)} KILLS"),
                (365, f"{info.get('deaths', 0)} DEATHS"),
            ]:
                draw.text((x+offset, y+h+40), text, font=self.label, fill="#d7e7df")
        return av.VideoFrame.from_image(image).reformat(format="yuv420p")


def open_output(destination, live):
    options = {"flvflags": "no_duration_filesize", "tls_verify": "1"} if live else {"movflags": "faststart"}
    if live and ssl.get_default_verify_paths().cafile:
        options["ca_file"] = ssl.get_default_verify_paths().cafile
    return av.open(destination, mode="w", format="flv" if live else "mp4",
                   timeout=(12, 12), options=options)


def audio_track(output):
    audio = output.add_stream("aac", rate=AUDIO)
    audio.codec_context.layout = "stereo"
    audio.codec_context.bit_rate = 128000
    return audio


def silence_until(output, audio, samples, end):
    # No microphone or system audio. Use the same timeline as the picture.
    while samples < end:
        frame = av.AudioFrame(format="fltp", layout="stereo", samples=1024)
        for plane in frame.planes:
            plane.update(bytes(plane.buffer_size))
        frame.sample_rate, frame.pts = AUDIO, samples
        samples += frame.samples
        output.mux(audio.encode(frame))
    return samples


def encode(feed, destination, seconds, live, *, stop_at=None):
    overlay = Overlay()
    with open_output(destination, live) as output:
        video = output.add_stream("libx264", rate=RATE)
        codec = video.codec_context
        codec.width, codec.height = WIDTH, HEIGHT
        codec.pix_fmt, codec.bit_rate = "yuv420p", 8_000_000
        codec.gop_size, codec.thread_count = RATE * 2, 3
        codec.options = {"preset": "ultrafast", "tune": "zerolatency",
                         "x264-params": "nal-hrd=cbr:vbv-maxrate=8000:vbv-bufsize=16000:scenecut=0"}
        audio = audio_track(output)
        output.start_encoding()
        frames = samples = 0
        last_source = last_frame = last_inset = None
        start = last_seen = next_report = time.monotonic()
        while not feed.ended.is_set():
            now = time.monotonic()
            if (seconds and now - start >= seconds) or (stop_at is not None and now >= stop_at):
                break
            views = feed.views(now) if isinstance(feed, CameraGroup) else None
            latest = feed.latest if views is None else (views[0][0] if views else None)
            inset = views[1] if views and len(views) > 1 else None
            secondary = inset[0][1] if inset else None
            if latest:
                last_seen = latest[0]
            if now - last_seen > 90:
                raise TimeoutError("No game frames for 90 seconds")
            source = latest[1] if latest and now - last_seen < 4 else None
            if source is not last_source or secondary is not last_inset or last_frame is None:
                last_frame = (overlay.paint(source, views[0][1], views[0][2], inset)
                              if views else overlay.paint(source, feed.stats, getattr(feed, "title", "Dereth")))
                last_source, last_inset = source, secondary
            last_frame.pts = frames
            last_frame.time_base = Fraction(1, RATE)
            output.mux(video.encode(last_frame))
            frames += 1
            samples = silence_until(output, audio, samples, frames * AUDIO / RATE)
            if now >= next_report:
                print(f"Sent {frames} frames in {now - start:.1f}s, last source age {now - last_seen:.2f}s", flush=True)
                if views is not None:
                    print(f"Live cameras {len(views)}", flush=True)
                next_report = now + 15
            time.sleep(max(0, start + frames / RATE - time.monotonic()))
        output.mux(video.encode(None))
        output.mux(audio.encode(None))
        print(f"Finished {frames} frames", flush=True)


def focused(port, destination, seconds, live):
    """Send the focused game's native H.264 frames once, with no re-encode or desktop input."""
    socket = create_connection(f"ws://127.0.0.1:{port}/watch", timeout=5,
                               origin=f"http://127.0.0.1:{port}", redirect_limit=0,
                               http_no_proxy=["127.0.0.1"])
    try:
        first, limit = None, time.monotonic() + 60
        while time.monotonic() < limit:
            try:
                data = socket.recv()
            except WebSocketTimeoutException:
                continue
            if not data:
                break
            if isinstance(data, bytes) and data.startswith((b"\x01\0\0\0\x01\x67", b"\x01\0\0\x01\x67")):
                first = data
                break
        if not first:
            raise TimeoutError("Missing focused game keyframe")
        with av.open(BytesIO(first[1:]), format="h264") as source:
            stream = source.streams.video[0]
            codec = stream.codec_context
            if (codec.width, codec.height) != (1920, 1080) or not codec.extradata:
                raise ValueError("Unexpected focused video")
            with open_output(destination, live) as output:
                video = output.add_stream_from_template(stream, opaque=True)
                audio = audio_track(output)
                output.start_encoding()
                start = report = last = time.monotonic()
                previous = -1
                frames = samples = total = 0
                data = first
                while data:
                    now = time.monotonic()
                    if seconds and now - start >= seconds:
                        break
                    if now - last > 10:
                        raise TimeoutError("Focused game stopped")
                    if isinstance(data, bytes):
                        # Each complete Annex B access unit is sent by WebCodecs
                        # in decode order. Preserve the actual source cadence.
                        if len(data) < 5 or data[0] > 1 or not data.startswith((b"\0\0\0\x01", b"\0\0\x01"), 1):
                            raise ValueError("Expected a focused camera")
                        last = now
                        packet = av.Packet(data[1:])
                        packet.stream = video
                        packet.time_base = Fraction(1, 1000)
                        previous = max(previous + 1, round((now - start) * 1000))
                        packet.pts = packet.dts = previous
                        packet.is_keyframe = bool(data[0])
                        output.mux(packet)
                        frames += 1
                        total += len(data)
                        samples = silence_until(output, audio, samples, previous * AUDIO / 1000)
                        if now - report >= 10:
                            print(f"1080p {frames/(now-report):.1f} fps, {total*8e-6/(now-report):.2f} Mbit/s, "
                                  f"{now-start:.0f}s sent", flush=True)
                            frames = total = 0
                            report = now
                    try:
                        data = socket.recv()
                    except WebSocketTimeoutException:
                        data = "waiting"
                output.mux(audio.encode(None))
    finally:
        socket.close()


def publish(feed, destination, seconds):
    """Retry transient output errors without extending the requested window."""
    deadline = time.monotonic() + seconds if seconds else None
    failures = 0
    while not feed.ended.is_set():
        started = time.monotonic()
        if deadline is not None and started >= deadline:
            return
        try:
            encode(feed, destination, 0, True, stop_at=deadline)
            return
        except (OSError, av.FFmpegError):
            # An exception message can contain the full destination URL.
            now = time.monotonic()
            failures = 1 if now - started >= 60 else failures + 1
            if failures >= 4 or not feed.latest or now - feed.latest[0] >= 90:
                raise
            delay = failures * 3
            if deadline is not None and now + delay >= deadline:
                return
            print(f"Live output interrupted. Retrying in {delay} seconds.", flush=True)
            if feed.ended.wait(delay):
                return


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preview", type=Path, help="Write a new local MP4")
    mode.add_argument("--youtube", action="store_true", help="Publish immediately to YouTube Live")
    parser.add_argument("--port", type=int, default=8770)
    parser.add_argument("--focus", action="store_true", help="Single --watch --focus game, H.264 at up to 1080p60")
    parser.add_argument("--inset-port", type=int, help="Second local camera, promoted if the first is offline")
    parser.add_argument("--title", default="Dereth", help="Public primary camera label")
    parser.add_argument("--inset-title", default="Second")
    parser.add_argument("--seconds", type=int, help="Default to 15 for preview, otherwise until the campaign ends")
    parser.add_argument("--key-file", type=Path, help="Optional owner-only file instead of a hidden prompt")
    args = parser.parse_args()
    if not 0 < args.port <= 65535 or (args.inset_port is not None and
                                     (not 0 < args.inset_port <= 65535 or args.inset_port == args.port)):
        parser.error("Use distinct local camera ports")
    if any(not re.fullmatch(r"[A-Za-z0-9 -]{1,9}", name) for name in (args.title, args.inset_title)):
        parser.error("Use short public camera labels")
    if args.seconds is not None and args.seconds <= 0:
        parser.error("Use a positive duration")
    if args.preview and (args.key_file or args.preview.exists() or args.preview.suffix != ".mp4"):
        parser.error("Preview requires a new .mp4 path and no key")
    if args.focus and args.inset_port:
        parser.error("Focused video is limited to one game")
    # An FFmpeg diagnostic can include the output URL. Never forward it.
    av.logging.set_level(av.logging.PANIC)
    output = ENDPOINT + key_value(args.key_file) if args.youtube else str(args.preview.resolve())
    if args.focus:
        return focused(args.port, output, args.seconds if args.youtube else args.seconds or 15, args.youtube)
    if args.inset_port or (args.youtube and args.seconds):
        feed = CameraGroup(args.port, args.inset_port, (args.title, args.inset_title))
    else:
        feed = Feed(args.port)
        feed.title = args.title
    try:
        deadline = time.monotonic() + 60
        while not feed.latest or not feed.stats:
            if feed.ended.wait(.1) or time.monotonic() > deadline:
                raise TimeoutError("No live gameplay feed")
        if args.youtube:
            publish(feed, output, args.seconds)
        else:
            encode(feed, output, args.seconds or 15, False)
    finally:
        feed.close()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Encoder stopped.")
    except Exception as error:
        # Keep credentials out of tracebacks and logs, including mux errors.
        print(f"Encoder stopped ({type(error).__name__}). Check the viewer, codecs and destination.",
              file=sys.stderr)
        sys.exit(1)
