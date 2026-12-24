"""Wire camera publisher. All statuses are fixed labels or counters."""
import fcntl, json, os, resource, signal, sys, threading, time
from fractions import Fraction
from pathlib import Path
from panels import ROOT, board, read_pi, read_jev
sys.path.insert(0,str(ROOT))
import memory_guard
import av
from websocket import create_connection, WebSocketTimeoutException

APP=Path.home()/'projects/WorldBuilder-ACME-Edition/external/holtburger/apps/holtburger-web'
sys.path.insert(0,str(APP/'rynth/cybernetic'))
import broadcast as media
media.AUDIO=48000

KEY=Path.home()/'.wb_youtube_stream_key'
HERE=ROOT/'stream'
ENABLE=HERE/'enabled'
FPS=30
KBPS=5000
STOP=threading.Event()
CLOCK=time.monotonic
heartbeat=CLOCK()
os.umask(0o077)
av.logging.set_level(av.logging.PANIC)

def status(label, **facts):
    row={'time':int(time.time()), 'pid':os.getpid(), 'state':label, **facts}
    pending=HERE/'.status'
    pending.write_text(json.dumps(row)+'\n')
    pending.replace(HERE/'status.json')

def halted():
    return not ENABLE.is_file()

def guard():
    while not STOP.wait(2):
        low=not memory_guard.optional_ok()
        if low or CLOCK()-heartbeat>45 or resource.getrusage(resource.RUSAGE_SELF).ru_maxrss>300*1024:
            status('resource-stop' if low or CLOCK()-heartbeat<=45 else 'output-stalled')
            os._exit(75)
        if halted():
            STOP.set()
            return

def belongs_to_pilot(port):
    # The connected end of this exact loopback socket must be owned by our campaign.
    pid=int((ROOT/'logs/relay.pid').read_text())
    proc=Path('/proc')/str(pid)
    args=(proc/'cmdline').read_bytes().split(b'\0')
    if not all(k in args for k in (os.fsencode(ROOT/'relay.py'),b'outside',b'wire')):
        return False
    with open('/proc/net/tcp') as f:
        inode=next((cols[9] for cols in map(str.split,f)
                    if cols[1:4]==['0100007F:2242',f'0100007F:{port:04X}','01']),None)
    if not inode: return False
    for link in (proc/'fd').iterdir():
        try:
            if os.readlink(link)==f'socket:[{inode}]': return True
        except FileNotFoundError: continue
    return False

class Camera:
    latest=None
    count=0
    error='waiting'
    def start(self):
        threading.Thread(target=self.connect,daemon=True).start()

    def connect(self):
        while not STOP.is_set():
            ws=None
            try:
                ws=create_connection('ws://127.0.0.1:8770/watch',timeout=3,origin='http://127.0.0.1:8770',
                                     redirect_limit=0,http_no_proxy=['127.0.0.1'])
                if not belongs_to_pilot(ws.sock.getsockname()[1]): raise PermissionError()
                decoder=av.CodecContext.create('vp8','r')
                decoder.thread_count=1
                last=CLOCK()
                stats=0
                synced=False
                while not STOP.is_set() and CLOCK()-last<12:
                    try: message=ws.recv()
                    except WebSocketTimeoutException: continue
                    if not message or message=='offline': break
                    if isinstance(message,str):
                        info=json.loads(message)
                        if info.get('wire') is not True or info.get('dashboard') is not True:
                            raise PermissionError()
                        stats=CLOCK()
                    elif len(message)<2097152 and CLOCK()-stats<8 and (message[0]==1 or synced):
                        for frame in decoder.decode(av.Packet(message[1:])):
                            if (frame.width,frame.height)!=(960,540): raise ValueError()
                            self.count+=1
                            last=CLOCK()
                            self.latest=(last,frame)
                            synced=True
            except Exception as e:
                self.error=type(e).__name__
            finally:
                self.latest=None
                if ws: ws.close(timeout=1)
            STOP.wait(2)

def frame_from_board(template,game):
    # Copy only the 960x540 game rectangle. Both surfaces are planar YUV420.
    # A new output frame avoids changing a frame still owned by the encoder.
    out=av.VideoFrame(1280,720,'yuv420p')
    for plane,static in zip(out.planes,template.planes):
        plane.update(static)
    if game:
        game=game.reformat(format='yuv420p')
        for dst,src in zip(out.planes,game.planes):
            target,source=memoryview(dst),memoryview(src)
            for y in range(src.height):
                a=y*dst.line_size
                b=y*src.line_size
                target[a:a+src.width]=source[b:b+src.width]
    return out

def encode(cam,preview=None):
    global heartbeat
    live=preview is None
    if live and halted(): return
    destination=media.ENDPOINT+media.key_value(KEY) if live else str(preview)
    with media.open_output(destination,live) as out:
        video=out.add_stream('libx264',rate=FPS)
        ctx=video.codec_context
        ctx.width,ctx.height=1280,720
        ctx.pix_fmt,ctx.bit_rate='yuv420p',KBPS*1000
        ctx.thread_count,ctx.gop_size=1,FPS*2
        ctx.profile,ctx.level='high',40
        ctx.options={'preset':'veryfast','tune':'zerolatency',
                     'x264-params':f'keyint={FPS*2}:min-keyint={FPS*2}:scenecut=0:bframes=0:rc-lookahead=0:vbv-maxrate={KBPS}:vbv-bufsize={KBPS*2}'}
        audio=media.audio_track(out)
        audio.codec_context.bit_rate=128000
        out.start_encoding()
        first=cam.count
        start=last=heartbeat=CLOCK()
        samples=frames=check=publish=0
        previous=old=cards=None
        while not STOP.is_set() and (live or frames<6*FPS):
            now=CLOCK()
            latest=cam.latest
            if latest: last=latest[0]
            if not live and now-last>180: raise TimeoutError()
            game=latest[1] if latest and now-last<4 else None
            if now>=check:
                cards=(*read_pi(),read_jev())
                check=now+4
            signature=(*cards,game is None)
            if previous!=signature:
                template=av.VideoFrame.from_image(board(*signature)).reformat(format='yuv420p')
                # Normalize line strides before copying into reusable output geometry.
                previous=signature
                old=None
            if game is not old or old is None:
                picture=frame_from_board(template,game)
                old=game
            picture.pts=frames
            picture.time_base=Fraction(1,FPS)
            out.mux(video.encode(picture))
            frames+=1
            samples=media.silence_until(out,audio,samples,frames*media.AUDIO//FPS)
            heartbeat=CLOCK()
            if now>=publish and frames>=FPS*3:
                status(('sending' if game else 'reconnecting') if live else 'preview',
                       frames=frames,seconds=round(now-start,1),cameraFrames=cam.count-first,
                       cameraAge=round(now-last,2),rssMiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss//1024,
                       piReview=cards[1] is not None,jev=len(cards[2]))
                publish=now+5
            if now-start-frames/FPS>12: raise TimeoutError()
            STOP.wait(max(0,start+frames/FPS-CLOCK()))
        out.mux(video.encode(None))
        out.mux(audio.encode(None))

def main():
    global heartbeat
    lock=(HERE/'publisher.lock').open('a')
    try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: return
    signal.signal(signal.SIGTERM,lambda *_:STOP.set())
    signal.signal(signal.SIGINT,lambda *_:STOP.set())
    live=sys.argv[1:]==['live']
    if not live and sys.argv[1:]!=['preview']: raise ValueError()
    if live and halted(): return
    if (live and not memory_guard.member(memory_guard.LIGHT)) or not memory_guard.optional_ok():
        status('resource-stop')
        return
    cam=Camera()
    cam.start()
    if live: threading.Thread(target=guard,daemon=True).start()
    failures=0
    while not STOP.is_set():
        began=CLOCK()
        if not live:
            status('waiting-for-camera')
            while not cam.latest or CLOCK()-cam.latest[0]>2:
                heartbeat=CLOCK()
                if STOP.wait(.25): return
                if heartbeat-began>45:
                    status('camera-unavailable',error=cam.error)
                    return
        try:
            status('connecting' if live else 'preview-start')
            encode(cam,None if live else HERE/'preview.mp4')
            status('stopped' if live else 'preview-ready')
            return
        except Exception as e:
            failures=1 if CLOCK()-began>120 else failures+1
            status('output-interrupted',error=type(e).__name__,attempt=failures)
            if not live or failures>=4: raise
            for _ in range(4*failures):
                heartbeat=CLOCK()
                if STOP.wait(1): return

if __name__=='__main__':
    try: main()
    except Exception as e:
        # Libraries can include the destination in their error messages.
        print(type(e).__name__,file=sys.stderr)
        sys.exit(1)
