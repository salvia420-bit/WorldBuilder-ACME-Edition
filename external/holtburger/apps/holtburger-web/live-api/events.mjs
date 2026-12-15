// One bounded log per paired tab. A single JS turn both replays and
// attaches subscribers, so events cannot fall into a gap between the two.
export class EventLog {
  seq = 0;
  history = [];
  polls = new Set();
  clients = new Map();

  page({ since = 0, topics = [], limit = 100 }) {
    const first = this.history[0]?.seq;
    const droppedBefore = since > 0 && since + 1 < first ? first : null;
    const events = [];
    let nextSeq = since;
    for (const envelope of this.history) {
      if (envelope.seq <= since) continue;
      nextSeq = envelope.seq;
      if (topics.length && !topics.includes(envelope.topic)) continue;
      events.push(envelope);
      if (events.length >= limit) break;
    }
    return { events, nextSeq, droppedBefore };
  }

  poll(filter, signal) {
    const current = this.page(filter);
    if (!filter.waitMs || current.events.length || signal.aborted) return current;
    return new Promise((resolve, reject) => {
      const done = error => {
        clearTimeout(timer);
        this.polls.delete(wake);
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(this.page(filter));
      };
      const wake = (topic, error) => {
        if (error || !filter.topics.length || filter.topics.includes(topic)) done(error);
      };
      const abort = () => done();
      const timer = setTimeout(abort, Math.min(30000, filter.waitMs));
      signal.addEventListener("abort", abort, { once: true });
      this.polls.add(wake);
    });
  }

  subscribe(client, { topics = [], since, includeMotionHz }) {
    const hz = includeMotionHz == null ? 0 : Math.min(15, Math.max(1, includeMotionHz));
    this.clients.set(client, { topics, hz, last: -Infinity });
    const page = this.page({ since: since ?? this.seq, limit: 2048, topics });
    for (const envelope of page.events) client({ kind: "event", envelope });
    return { subscribed: topics, latestEventSeq: this.seq, nextSeq: page.nextSeq, replayed: page.events.length, droppedBefore: page.droppedBefore };
  }

  motionRate() {
    return Math.max(0, ...Array.from(this.clients.values(), c => c.hz));
  }

  motion(motion) {
    const now = performance.now();
    for (const [send, client] of this.clients) {
      if (client.hz && now - client.last >= 1000 / client.hz - 2) {
        client.last = now;
        send({ kind: "motion", motion });
      }
    }
  }

  publish(topic, event) {
    const envelope = { topic, event, seq: ++this.seq, timestampMs: Date.now() };
    this.history.push(envelope);
    if (this.history.length > 2048) this.history.shift();
    for (const [send, { topics }] of this.clients) {
      if (!topics.length || topics.includes(topic)) send({ kind: "event", envelope });
    }
    for (const wake of this.polls) wake(topic);
  }

  close(error) {
    for (const wake of this.polls) wake(null, error);
    this.clients.clear();
    this.history.length = 0;
  }
}
