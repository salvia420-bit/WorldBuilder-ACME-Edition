"""Pure developer-side summaries of closed observation windows. No game or network writes."""
import json
from collections import Counter


DURATIONS = ('travel', 'combat', 'loot', 'recovery', 'death', 'resupply')
TOTALS = {'paid': 'paid', 'linked': 'directXp', 'xp': 'allXp', 'deaths': 'losses'}
ACTIONS = ('study', 'heal', 'buy', 'cast', 'attune', 'talk', 'shop', 'recall')
DECISIONS = ('scout', 'revisit', 'hunt', 'portal', 'talk', 'shop', 'attune')
APPROACHES = ('talk', 'scout', 'shop', 'leave')
RESULTS = {'issue': 'Issued', 'confirmed': 'Confirmed', 'unconfirmed': 'Unconfirmed'}
EVENTS = (
    'xp', 'combat-yield', 'session', 'sample', 'field-lock', 'death', 'retreat',
    'decision', 'outcome', *RESULTS, 'portal-contact',
    'portal-availability', 'entrance-search', 'entrance-search-end', 'arrival',
    'portal-appraisal', 'interior-start', 'practice-end', 'transfer-learned',
    'transfer-field', 'interior-result', 'pressure-hop', 'stone-bend', 'stone-return'
)


def window(db, start, end):
    """Aggregate (start, end] between consecutive local economy-review sequences.

    The operator opens the database read-only. No file discovery, model calls or
    controller imports. Ordinary interrupted activity remains in the denominator.
    Reject missing boundaries, omitted windows and oversized ranges.
    """
    if not 0 < natural(end) - natural(start) <= 25000:
        raise ValueError('invalid window extent')
    markers = list(db.execute(
        "SELECT seq, data FROM events WHERE seq BETWEEN ? AND ? AND type='economy-review' "
        "ORDER BY seq LIMIT 3", (start, end)))
    if [seq for seq, _ in markers] != [start, end]:
        raise ValueError('need consecutive completed intervals')
    placeholders = ','.join('?' for _ in EVENTS)
    events = db.execute(
        f"SELECT type, data FROM events WHERE seq>? AND seq<=? AND type IN ({placeholders}) "
        "ORDER BY seq LIMIT 25000", (start, end, *EVENTS))
    return aggregate(((kind, json.loads(raw)) for kind, raw in events), json.loads(markers[1][1]))


def natural(v):
    if type(v) is not int or not 0 <= v < 2**53:
        raise ValueError("invalid observation count")
    return v


def aggregate(events, totals):
    """One pass. No entity fields, absolute times, coordinates or arbitrary labels escape."""
    t = {k: natural(totals[k]) for k in ('ms', *DURATIONS, *TOTALS)}
    if not t['ms'] or sum(t[k] for k in DURATIONS) != t['ms']:
        raise ValueError("incomplete observation time")
    counts = Counter()
    for kind, e in events:
        if kind == 'outcome' and e.get('kind') in ('scout', 'revisit'):
            # A late sighting and a terminal outcome can occur in
            # different intervals. Count the closed walk once here.
            w = e.get('warning')
            stopped = e.get('outcome') == 'unsafe' and e.get('reason') == 'hazard'
            if stopped and type(w) is dict:
                counts['walkWarnings'] += 1
                if (w.get('count') == 1 and w.get('recovery') is True and
                        not any(w.get(k) for k in ('recent', 'high', 'avoid', 'costly', 'depleted'))):
                    counts['recoveryOnly'] += 1
            if type(e.get('walkMargin')) is dict:
                counts['widePasses'] += 1
                counts['passStops'] += int(stopped)
            if e.get('waitedForLevel') is True:
                counts['waitedForLevel'] += 1
                counts['waitStops'] += int(stopped)
        if kind == 'sample':
            f = e.get('fieldContext') or {}
            counts['samples'] += 1
            counts['fieldSamples'] += int(isinstance(e.get('fieldContext'), dict))
            for field, label in (('creatures', 'occupied'), ('peers', 'peers'), ('underAttack', 'attacked')):
                counts[label] += int(bool(f.get(field)))
            if e.get('maxHp') and e.get('hp') is not None:
                counts['critical'] += int(0 < e['hp'] * 4 <= e['maxHp'])
        elif kind == 'field-lock':
            counts['locks'] += 1
            estimate = e.get('level') or e.get('estimate')
            player = e.get('player')
            if estimate and player:
                counts['ratedLocks'] += 1
                counts['nearLocks'] += int(4 * player <= 5 * estimate <= 6 * player)
                counts['highLocks'] += int(5 * estimate > 6 * player)
            counts['groupLocks'] += int((e.get('group') or 0) > 1)
        elif kind == 'xp':
            counts['allXp'] += natural(e['gain'])
        elif kind == 'combat-yield':
            gain = natural(e['gain'])
            counts['paid'] += 1
            counts['directXp'] += gain
            counts['bestXp'] = max(counts['bestXp'], gain)
        elif kind == 'retreat':
            counts['escapes'] += 1
        elif kind == 'death':
            counts['losses'] += 1
            last = e.get('sight') or {}
            counts['lostFleeing'] += int(bool(last.get('retreating')))
            counts['lostInGroup'] += int((last.get('close') or 0) >= 2)
            hits = (i for i in e.get('incoming', []) if i.get('outcome') == 'hit')
            counts['recentMagicAtLoss'] += int(any(i.get('mode') == 'magic' for i in hits))
        elif kind == 'outcome' and e.get('kind') in APPROACHES and e.get('outcome') in ('blocked', 'timeout'):
            result = e['outcome']
            counts[e['kind'] + result.title()] += 1
            counts[result + 'Ms'] += natural(e.get('duration', 0))
        elif kind == 'outcome' and e.get('kind') == 'attune' and e.get('outcome') == 'lost':
            counts['attuneLost'] += 1
            counts['attuneLostMs'] += natural(e.get('duration', 0))
        elif kind == 'stone-bend':
            counts['attuneBends'] += 1
        elif kind == 'stone-return':
            counts['attuneReacquired'] += 1
        elif kind == 'pressure-hop':
            counts['hopChecks'] += 1
            counts['hopGrade'] += int(e.get('clear') is False and e.get('obstacle') == 'grade')
            counts['hopSent'] += int(e.get('clear') is True and e.get('sent') is True)
        elif kind == 'outcome' and e.get('kind') == 'portal':
            if e.get('outcome') == 'success':
                counts['portalSuccess'] += 1
            elif e.get('outcome') == 'unsafe':
                counts['portalUnsafe'] += 1
            else:
                counts['portalOtherEnd'] += 1
        elif kind == 'entrance-search':
            counts['searchStarts'] += 1
        elif kind == 'entrance-search-end':
            counts['searchEnds'] += 1
            if e.get('reason') == 'stalled':
                counts['stalled'] += 1
                counts['stalledNoCheck'] += int(not e.get('checks'))
        elif kind == 'portal-appraisal':
            counts['inspections'] += 1
        elif kind == 'portal-availability':
            counts['disabled'] += int(e.get('active') is False)
            counts['restored'] += int(e.get('active') is True)
        elif kind == 'portal-contact':
            counts['contacts'] += 1
        elif kind == 'arrival' and str(e.get('goal', '')).startswith('portal:'):
            counts['portalGoalArrivals'] += 1
        elif kind == 'interior-start':
            counts['indoorStarts'] += 1
        elif kind == 'interior-result':
            counts['indoorResults'] += 1
            counts['indoorPaid'] += natural(e.get('paid', 0))
        elif kind == 'transfer-learned':
            counts['interchanges'] += 1
            counts['mostOptions'] = max(counts['mostOptions'], natural(e['options']))
            counts['mostUntried'] = max(counts['mostUntried'], natural(e.get('unknown', 0)))
        elif kind == 'transfer-field':
            counts['followups'] += 1
        elif kind == 'practice-end' and e.get('stop') == 'pressure':
            counts['practiceInterrupted'] += 1
        elif kind == 'session':
            counts['sessionStarts'] += 1
        elif kind == 'decision':
            if e.get('kind') in DECISIONS:
                counts[e['kind'] + 'Decisions'] += 1
            if e.get('kind') in ('scout', 'revisit') and 'crowdCrossings' in e:
                counts['crowdWalks'] += 1
                counts['projectedPasses'] += natural(e['crowdCrossings'])
        elif kind in RESULTS and e.get('kind') in ACTIONS:
            counts[e['kind'] + RESULTS[kind]] += 1
            if e.get('kind') == 'heal' and kind == 'unconfirmed' and e.get('chargeSpent'):
                counts['healSpentUnconfirmed'] += 1
            if kind == 'unconfirmed' and e.get('kind') == 'cast' and e.get('refused') is True:
                counts['castRefused'] += 1
            if (kind == 'unconfirmed' and e.get('kind') == 'study' and
                    all(e.get(flag) is True for flag in ('useDone', 'retained', 'studyNotice', 'mentionsSkill')) and
                    not any(e.get(flag) for flag in ('interrupted', 'errorCode', 'refused')) and
                    bool(e.get('untrained')) != bool(e.get('studySkill'))):
                counts['studySkillNotice'] += 1
    if any(t[key] != counts[metric] for key, metric in TOTALS.items()):
        raise ValueError("journal and interval totals disagree")
    for key in ('blocked', 'timeout', 'attuneLost'):
        if counts[key + 'Ms']:
            counts[key + 'Sec'] = round(counts.pop(key + 'Ms') / 1000)
    stats = {key + 'Sec': round(t[key] / 1000) for key in DURATIONS}
    stats['activeSec'] = round(t['ms'] / 1000)
    stats['losses'] = t['deaths']
    return {**stats, **{k: natural(v) for k, v in counts.items() if v}}


METRICS = frozenset('''
    activeSec travelSec combatSec deathSec resupplySec lootSec recoverySec
    fieldSamples blockedSec timeoutSec hopChecks hopGrade hopSent
    crowdWalks projectedPasses castRefused studySkillNotice
    samples occupied peers attacked critical locks ratedLocks nearLocks highLocks groupLocks
    allXp paid directXp bestXp escapes losses lostFleeing lostInGroup recentMagicAtLoss
    attuneLost attuneLostSec attuneBends attuneReacquired
    walkWarnings recoveryOnly widePasses passStops waitedForLevel waitStops
    searchStarts searchEnds stalled stalledNoCheck inspections disabled restored contacts
    portalGoalArrivals indoorStarts portalSuccess portalUnsafe portalOtherEnd
    practiceInterrupted sessionStarts healSpentUnconfirmed
    indoorResults indoorPaid interchanges mostOptions mostUntried followups
'''.split()) | {name + end for name in APPROACHES for end in ('Blocked', 'Timeout')} | {
    name + 'Decisions' for name in DECISIONS} | {
    name + end for name in ACTIONS for end in RESULTS.values()
}


def packet(rows):
    if not 1 <= len(rows) <= 3:
        raise ValueError("missing or excess intervals")
    if any(type(r) is not dict or not (r.keys() <= METRICS) or not r.get('activeSec') for r in rows):
        raise ValueError("unrecognized observation")
    safe = [{k: natural(v) for k, v in r.items()} for r in rows]
    return {'definitions': (
        'Chronological complete windows, last is the subject. Absent counters zero. '
        'Active time excludes downtime. Times in seconds are rounded. Sample counts measure observations. '
        'FieldSamples are snapshots with exposure data. Attacked and peers count those snapshots. '
        'Losses counts new deaths. DeathSec includes recovery carried from earlier windows. '
        'CombatSec includes pressure and fleeing. BlockedSec and timeoutSec are separate approach outcomes '
        'that overlap the activity clock. HopGrade counts rejected slopes, hopSent requests only. '
        'ProjectedPasses estimates approaches within 14m on crowdWalks, not actual contacts. '
        'CastRefused and studySkillNotice (acknowledged, retained lesson) are subsets of unconfirmed. '
        'A charged unconfirmed heal spent a unit. Order and receipt counts are independent. '
        'AttuneLost counts walks ending on lost sight. AttuneLostSec overlaps active time. '
        'AttuneBends and attuneReacquired count sight changes. Only attuneConfirmed confirms a bind. '
        'WalkWarnings are recorded safety stops. RecoveryOnly counts solitary stops solely from the recovery rule. '
        'WidePasses and waitedForLevel count closed walks that used each allowance. PassStops and waitStops '
        'are their overlapping subsets ending on a warning. No attack or successful passage is implied. '
        'Near/high locks use estimates at 80-120% or above 120% of player level. '
        'Paid counts direct rewards. BestXp is a single reward. Searches, issues and results can cross boundaries. '
        'Inspections, contacts, portal-goal arrival and indoor starts are distinct unpaired counts. '
        'Interchanges have a witnessed entry and a different exit. IndoorPaid belongs to completed trips '
        'and can overlap Paid. Followups count recorded outdoor evaluations after an exit. '
        'Recent magic means at least one hit in the short pre-loss trace. Cause is unknown. '
        'Unconfirmed actions have unknown effects. No counters identify individual actors or actions.'
    ), 'windows': safe}


def choice(question, **options):
    return {'type': 'choice', 'instructions': question, 'criteria': options}


QUESTIONS = {
    'signal': choice(
        'For a developer reviewing the latest window, pick the most consequential observable symptom '
        'relative to prior windows. Normalize rates by exposure. Treat a loss as new only for positive losses. '
        'Consider blocked and timed-out approaches together. Do not advise play.',
        loss='Losses with exposure or interrupted recovery.',
        travel='Travel dominates with little direct reward per active second.',
        entry='Repeated searches close without an observed check or contact.',
        blocked='Repeated blocked objectives or a failed egress consume time.',
        sight='Repeated loss of a marker ends approaches before confirmation.',
        clearance='Repeated walking interruptions with only a recovery warning recorded.',
        mix='Low return per reward and few near locks among rated locks.',
        action='A concentration of unconfirmed actions, beyond open boundary effects.',
        none='No clear regression, insufficient evidence or improved throughput.'),
    'confound': choice(
        'Which alternative explanation should the developer rule out FIRST before alleging a software defect?',
        window='Missing time, restart or an event split between windows.',
        sample='Rare events or too few observations to extrapolate.',
        timing='Delayed confirmation or damage masks an effect.',
        exposure='Different observed enemy mix or exposure changes the base rate.',
        identity='Unpaired search, contact or outcome counters might describe different objects.',
        other='None identifiable from these windows.')
}

PROMPT = (
    "Independent developer reasoning review of the latest completed window. Compare with the previous window when available. "
    "Separate paid per active hour from directXp per payment. Identify the larger relative change and a rival explanation. "
    "If a denominator is zero or missing, mark the comparison unresolved. Give conclusions only. "
    "Use only these aggregate counters. In at most 85 words give one falsifiable, specific synthetic event replay "
    "with a numeric observation from the last window, a minimal counterexample "
    "or paired control, and an exact pass/fail assertion. "
    "Use ordered events that would expose a timing or state transition bug. "
    "Include a control with similar counts and a different valid outcome. "
    "A sum of counters alone is insufficient. "
    "If evidence is sparse test an ambiguity instead of assuming a fault. "
    "No game strategies, locations, real names, code execution, commands, external knowledge "
    "or play recommendations. Plain text only."
)
