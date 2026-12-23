"""Only these fixed local socket pairs cross the player's network namespace."""
import asyncio, os, sys
from pathlib import Path

async def copy(src, dst):
    try:
        while chunk := await src.read(65536):
            dst.write(chunk)
            await dst.drain()
    except (OSError, asyncio.CancelledError):
        pass
    finally:
        dst.close()

async def handle(reader, writer, connect):
    try:
        other, output = await connect()
        await asyncio.gather(copy(reader, output), copy(other, writer))
    except OSError:
        writer.close()

async def start_player(wire):
    # The protocol player transfers full JSON snapshots frequently.
    # Prefer a smaller young generation for the short-lived copies.
    args = ["/node/bin/node","--no-warnings"]
    env = None
    if wire == "protocol":
        args.extend(["--optimize-for-size","--max-semi-space-size=2"])
        env = dict(os.environ, MALLOC_ARENA_MAX="2")
    return await asyncio.create_subprocess_exec(
        *args,"rynth/cybernetic/campaign.mjs","resume",
        os.environ['PLAYER_ID'],"--profile","/profile.json","--login","/login.json",
        "--"+wire,"--minutes",os.environ["PLAYER_MINUTES"],"--checkpoint-minutes","5",env=env)

async def main():
    role, folder, wire = sys.argv[1:]
    ports = [18080, 18765] + ([8770] if wire == 'wire' else [])
    servers=[]
    for port in ports:
        path = Path(folder)/str(port)
        if (role == 'inside') == (port == 8770):
            path.unlink(missing_ok=True)
            async def unix_in(r,w,p=port):
                await handle(r,w,lambda:asyncio.open_connection('127.0.0.1',p))
            server=await asyncio.start_unix_server(unix_in,str(path))
        else:
            async def tcp_in(r,w,p=str(path)):
                await handle(r,w,lambda:asyncio.open_unix_connection(p))
            server=await asyncio.start_server(tcp_in,'127.0.0.1',port)
        servers.append(server)
    if role == "inside":
        work=await start_player(wire)
        raise SystemExit(await work.wait())
    await asyncio.gather(*(s.serve_forever() for s in servers))

if __name__=='__main__':
    os.umask(0o077)
    asyncio.run(main())
