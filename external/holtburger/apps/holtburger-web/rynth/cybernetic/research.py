"""Query the local ACC index and check its leads against player observations."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
from statistics import median
import tempfile
from zipfile import ZipFile


# These are FTS5 expressions, not prompts for a language model. The answers
# below are leads. Only independent receipts in the campaign can prove a gain.
QUESTIONS = {
    "What sets maximum Health and Stamina?": '"Endurance" AND "Health" AND "Stamina"',
    "Which early raises compete with attributes?": '"Melee Defense" AND "Health" AND "first"',
    "How does missing Health affect a kit in combat?": '"Healing" AND "kit" AND "combat"',
    "How does carrying load affect travel and defense?": '"Burden" AND "Strength" AND "encumbrance"',
    "Which resting postures change recovery?": '"posture" AND "regeneration" AND "Stamina"',
    "What restricts the starter dungeon entrances?": '"Holtburg Redoubt" OR "Holtburg Dungeon" OR "Penguin Den"',
    "How does a Hub shortcut work?": '"Facility Hub" AND "portal" AND "gem"',
    "Hunt near a starter town or travel?": '"starter towns" AND "Facility Hub"',
    "What outdoor camps cover levels 15 to 40?": '"Osteth Monster Training Camps"',
    "How do the two drudge variants compare?": '"Drudge Skulker" OR "Drudge Slinker"',
    "Which Soldier skills matter for equipment?": '"Soldier" AND "Heavy Weapons"',
    "How much shield protection can the character use?": '"Shield" AND "specialized" AND "armor level"',
    "What armor does the Academy provide?": '"Academy" AND "armor level"',
    "What effect does the Pathwarden trinket grant?": '"Pathwarden Trinket"',
    "How is item activation checked?": '"Arcane Lore" AND "difficulty"',
    "Do the Female Tusker XP sources agree?": '"Female Tusker" AND experience',
    "How much is the next Warden hand-in worth?": '"Facility Hub" AND "wardens" AND experience',
    "Which task is near Sanamar?": '"Polardillo Kill Task"',
    "How many Mukkir are required?": '"Small Fledgling Mukkir" AND "kill"',
}


def readonly(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA query_only=ON")
    return db


@contextmanager
def reference(archive, index=None):
    if index is not None:
        with closing(readonly(index)) as db:
            yield db
        return
    with tempfile.TemporaryDirectory() as temp:
        target = Path(temp) / "index.sqlite"
        with ZipFile(archive) as source:
            entries = [p for p in source.infolist() if p.filename.endswith("rag/index/ac_rag.db")]
            if len(entries) != 1 or entries[0].file_size > 512 * 1024 ** 2:
                raise ValueError("Expected one ACC rag/index/ac_rag.db up to 512 MiB")
            with source.open(entries[0]) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
        with closing(readonly(target)) as db:
            yield db


def search(index, query, limit):
    result = {}
    # Fixed identifiers. All search strings and row limits are parameters.
    for table, fields in (("qa_fts", "question,answer"), ("claims_fts", "id,statement"),
                          ("chunks_fts", "chunk_id,text")):
        sql = f"SELECT {fields} FROM {table} WHERE {table} MATCH ? ORDER BY rank LIMIT ?"
        result[table] = [{"source": key, "excerpt": " ".join(text.split())[:280]}
                         for key, text in index.execute(sql, (query, limit))]
    return result


def milestone(index, level, xp):
    row = index.execute("SELECT id, statement FROM claims_fts WHERE id LIKE ?",
                        (f"appendix-experience-tables-%-{level}",)).fetchall()
    values = {}
    for key, text in row:
        match = re.match(rf"Level {level + 1} begins at (?:a cumulative experience total of )?([\d,]+)", text)
        if match:
            values[int(match[1].replace(",", ""))] = key
    if len(values) == 1:
        total, source = values.popitem()
        return {"source": source, "level": level + 1, "total": total, "remaining": max(0, total - xp)}


def select(d, keys):
    return {key: d[key] for key in keys.split() if key in d}


def equipment(db):
    raw = db.execute("SELECT data FROM events WHERE type='loadout' ORDER BY seq DESC LIMIT 1").fetchone()
    if not raw:
        return {}
    sheet = json.loads(raw[0])
    known = {}
    for (data,) in db.execute("SELECT data FROM events WHERE type='appraisal' ORDER BY seq"):
        item = json.loads(data)
        known[item["guid"]] = item
    worn = []
    for piece in sheet["items"]:
        if not piece["mask"]:
            continue
        row = select(piece, "wcid name mask")
        obs = known.get(piece["guid"], {})
        if obs.get("wcid") == piece["wcid"] and obs.get("name") == piece["name"]:
            row.update(select(obs, "armor skill damage delay offense spells"))
            if obs.get("damage") and 0 <= obs.get("variance", -1) <= 1:
                row["meanRoll"] = round(obs["damage"] * (1 - obs["variance"] / 2), 2)
        worn.append(row)
    return {"observedMs": sheet["at"], "worn": worn, "skills":
            {k: select(v, "training current base") for k, v in sheet["skills"].items()
             if k in ("6", "14", "44", "48")}}


def yields(db, world):
    # Keep post-activation and pre-activation samples separate. Do not
    # attribute shop, skill, quest or unpaired XP to the nearest creature.
    groups = defaultdict(list)
    active = None
    for kind, data in db.execute("""SELECT type,data FROM events WHERE
            type IN ('session','combat-yield','trinket') ORDER BY seq"""):
        e = json.loads(data)
        if kind == "session":
            active = None
        elif kind == "trinket":
            active = e.get("active")
        else:
            groups[e["wcid"], active].append(e["gain"])
    rows = []
    for (wcid, active), gains in groups.items():
        fact = world.execute("SELECT name,level FROM entity WHERE wcid=? AND kind='creature'", (wcid,)).fetchone()
        if not fact:
            continue
        mode, n = Counter(gains).most_common(1)[0]
        rows.append({"wcid": wcid, "name": fact[0], "level": fact[1], "active": active,
                     "samples": len(gains), "median": median(gains), "mode": mode, "modeCount": n})
    return sorted(rows, key=lambda r: (-r["samples"], r["wcid"]))


def snapshot(db, world, index):
    db.execute("BEGIN")
    try:
        row = db.execute("SELECT memory,sample FROM campaign").fetchone()
        if not row or not row[0]:
            raise ValueError("Campaign has no checkpoint")
        memory, sample = json.loads(row[0]), json.loads(row[1] or "{}")
        now, xp = memory["elapsed"], memory["lastXp"]
        start = max(0, now - 600000)
        before = db.execute("""SELECT data FROM events WHERE type='xp'
            AND (data->>'at')<=? ORDER BY seq DESC LIMIT 1""", (start,)).fetchone()
        gain = xp - (json.loads(before[0])["total"] if before else memory.get("initialXp", 0))
        def latest(kind, keys):
            last = db.execute("SELECT data FROM events WHERE type=? ORDER BY seq DESC LIMIT 1", (kind,)).fetchone()
            return select(json.loads(last[0]), keys) if last else None

        return {"playedMs": now, "level": memory["level"], "totalXp": xp,
                "next": milestone(index, memory["level"], xp),
                "healthReview": latest("health-review", "at level budget hp max expected target deficit endurance "
                                       "rank targetRank stamina enduranceReview healing load pressure defense recentDrop refs"),
                "dungeonReview": latest("dungeon-review", "at level ceiling viaHub candidates best score "
                                        "baseline hurdle hold excluded"),
                "trip": select(memory.get("dungeons", {}).get("open", {}), "name start phase level shortcut"),
                "lastTrip": latest("dungeon-result", "at name reason duration entered indoorXp indoorKills cells "
                                   "travelMs returnMs minHp minStamina closeCall won"),
                "windowMs": now - start, "windowXp": gain,
                "xpPerMinute": round(gain * 60000 / (now - start)) if now > start else None,
                "unspent": sample.get("unspent"), "pack": select(sample.get("pack") or {}, "kits free burdenPercent"),
                "loadout": equipment(db), "charm": select(memory.get("charm", {}),
                    "active xpSpell equipped difficulty lore mana at"), "observedKillXp": yields(db, world)}
    finally:
        db.rollback()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--home", type=Path, default=os.getenv("DERETH_HOME") or Path.home() / ".local/share/dereth")
    p.add_argument("--archive", type=Path, help="ACC release zip, defaults to HOME/acc.zip")
    p.add_argument("--index", type=Path, help="use a previously extracted ACC ac_rag.db")
    p.add_argument("--ask", action="append", help="FTS5 query, repeatable. Default is the field question set.")
    p.add_argument("--campaign", action="append", default=[], help="campaign ID, repeatable")
    p.add_argument("--limit", type=int, choices=range(1, 11), default=2)
    args = p.parse_args()
    if any(not re.fullmatch("[a-z][a-z0-9-]{0,38}", name) for name in args.campaign):
        p.error("Invalid campaign ID")
    queries = {q: q for q in args.ask} if args.ask else QUESTIONS
    with reference(args.archive or args.home / "acc.zip", args.index) as index:
        try:
            data = {"questions": {label: {"fts": expr, **search(index, expr, args.limit)}
                                  for label, expr in queries.items()}, "campaigns": {}}
        except sqlite3.OperationalError as exc:
            p.error(str(exc))
        for name in args.campaign:
            with closing(readonly(args.home / "world.sqlite")) as world, \
                    closing(readonly(args.home / name / "campaign.sqlite")) as db:
                data["campaigns"][name] = snapshot(db, world, index)
        print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
