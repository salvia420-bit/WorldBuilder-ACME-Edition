"""Build a local, read-only Dereth atlas from the ACC release and WorldBuilder."""
import argparse
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
from contextlib import closing
from zipfile import ZipFile

ENRICHMENT = Path(__file__).resolve().parents[6] / "pipeline_data/enrichment/canonical_enrichment.json"


def compile_world(archive, enrichment, output):
    with ZipFile(archive) as source, closing(sqlite3.connect(output)) as db, db:
        paths = [name for name in source.namelist() if name.endswith("data/bot/entities.json")]
        if len(paths) != 1:
            raise ValueError("Expected one ACC data/bot/entities.json in the archive")
        prefix = paths[0][:-len("bot/entities.json")]

        def read(path):
            return json.loads(source.read(prefix + path))

        ontology = {r["wcid"]: r for r in json.loads(enrichment.read_bytes())["entries"]}
        db.executescript("""
            PRAGMA foreign_keys=ON;
            CREATE TABLE source(name TEXT PRIMARY KEY, sha256 TEXT);
            CREATE TABLE entity(wcid INTEGER PRIMARY KEY, name TEXT, kind TEXT, level INTEGER,
                                family TEXT, difficulty TEXT, behavior TEXT);
            CREATE TABLE conflict(wcid INTEGER PRIMARY KEY, acc_name TEXT, ontology_name TEXT);
            CREATE TABLE extra(wcid INTEGER PRIMARY KEY, name TEXT, weenie_type INTEGER);
            CREATE TABLE placement(lb INTEGER, cell INTEGER, x REAL, y REAL, z REAL,
                                   wcid INTEGER REFERENCES entity, via TEXT);
            CREATE TABLE claim(kind TEXT, name TEXT, property TEXT, value TEXT, refs TEXT);
            CREATE TABLE handbook(slug TEXT, part TEXT, data TEXT, PRIMARY KEY(slug,part)) WITHOUT ROWID;
            CREATE TABLE dungeon(lb INTEGER PRIMARY KEY, name TEXT, coords TEXT);
        """)
        for path in (archive, enrichment):
            db.execute("INSERT INTO source VALUES(?,?)", (path.name, hashlib.sha256(path.read_bytes()).hexdigest()))
        for key, row in read("bot/entities.json").items():
            wcid = int(key)
            match = ontology.get(wcid, {})
            if match and match["name"].casefold() != row["name"].casefold():
                db.execute("INSERT INTO conflict VALUES(?,?,?)", (wcid, row["name"], match["name"]))
                match = {}
            db.execute("INSERT INTO entity VALUES(?,?,?,?,?,?,?)", (
                wcid, row["name"], row["kind"], row.get("level"), match.get("creature_family"),
                match.get("difficulty_tier"), match.get("behavior")))
        # The bot atlas omits many inventory objects. Keep these entries
        # separate from placed objects and from conflicting identities.
        db.executemany("""INSERT INTO extra SELECT ?,?,?
                          WHERE NOT EXISTS (SELECT 1 FROM entity WHERE wcid=?)""",
                       ((key, row["name"], row.get("weenieType"), key) for key, row in ontology.items()))
        with source.open(prefix + "bot/placements.jsonl") as rows:
            for line in rows:
                r = json.loads(line)
                cell = int(r["cell"], 16)
                if cell >> 16 != int(r["landblock"], 16):
                    raise ValueError(f"Invalid landblock for {cell:x}")
                db.execute("INSERT INTO placement VALUES(?,?,?,?,?,?,?)",
                           (cell >> 16, cell, r["x"], r["y"], r["z"], r["wcid"], r["via"]))
        for d in read("bot/dungeons.json"):
            db.execute("INSERT INTO dungeon VALUES(?,?,?)", (int(d["landblock"], 16), d["name"], d["coords"]))
        kinds = ["quest", "vendor", "item", "creature", "npc", "skill", "spell", "recipe"]
        # The bot index's "levels" is a count of floors. Admission rules,
        # the Health formula and XP tables are in the structured guide.
        # Retain claim IDs, including differing claims for the same name.
        # Keep every release category, including location, town and event
        # prerequisites. A required core file missing still fails the rebuild.
        entities = prefix + "entities/"
        kinds += sorted({Path(path).stem for path in source.namelist()
                         if path.startswith(entities) and path.endswith(".json")
                         and "/" not in path[len(entities):]} - set(kinds))
        for kind in kinds:
            for row in read(f"entities/{kind}.json"):
                for prop, values in row["attributes"].items():
                    for v in values:
                        db.execute("INSERT INTO claim VALUES(?,?,?,?,?)", (kind, row["name"], prop,
                                   json.dumps(v["value"], ensure_ascii=False), json.dumps(v["claim_ids"])))
        # Tables can contain entire reward ladders where the structured
        # claims mention only two steps. Keep pages local and addressable
        # by source. Never inject arbitrary guide prose into the client.
        for part, folder in (("guide", prefix.removesuffix("data/") + "prose_v2/"), ("qa", prefix + "qa/")):
            for path in source.namelist():
                if not path.startswith(folder) or not path.endswith(".json") or "/" in path[len(folder):]:
                    continue
                page = json.loads(source.read(path))
                db.execute("INSERT INTO handbook VALUES(?,?,?)", (Path(path).stem, part,
                           json.dumps(page, ensure_ascii=False, separators=(",", ":"))))
        db.execute("CREATE INDEX location ON placement(lb)")
        db.execute("CREATE INDEX by_name ON claim(kind, name COLLATE NOCASE)")
        return {t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
                for t in ("entity", "extra", "placement", "conflict", "claim", "dungeon", "handbook")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--ontology", type=Path, default=ENRICHMENT)
    args = parser.parse_args()
    if args.output.resolve() in (args.archive.resolve(), args.ontology.resolve()):
        parser.error("Output must differ from both inputs")
    args.output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as directory:
        temp = Path(directory) / "world.sqlite"
        counts = compile_world(args.archive, args.ontology, temp)
        temp.replace(args.output)
        print(json.dumps(counts))
