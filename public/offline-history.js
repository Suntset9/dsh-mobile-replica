// Cache delivered message bodies per paired identity, separately from the resend queue.
const maxSessions = 24, maxRows = 600, maxChars = 512 * 1024;
const prefix = owner => 'offline-history:' + owner + ':';

export function cachedBody(previous, rows, ranges, codex = false) {
  const retained = previous.filter(row => !ranges.some(r => r.start <= row.seq && row.seq <= r.end));
  const incoming = rows.filter(row => Number.isSafeInteger(row.seq) && row.text && ['user','assistant'].includes(row.role))
    .map(({seq, role, text, turnId, itemId, phase, persistent, questionRecord, questionAnswers}) => ({seq, role, text,
      ...(codex && turnId ? {turnId,itemId,...(phase ? {phase} : {}),...(persistent ? {persistent} : {}),
        ...(questionAnswers?.length ? {questionAnswers} : {}), ...(persistent && questionRecord?.length ? {questionRecord} : {})} : {})}));
  // A legacy gateway can return just the answer the next time this range is fetched.
  // Reuse a recovered quote only for the exact same native input and answer.
  if (codex) {
    const known = new Map(previous.filter(r => r.questionAnswers?.some(a => a.question)).map(r => [r.seq,r]));
    for (const row of incoming) {
      const prior = known.get(row.seq);
      if (!prior || !row.itemId || row.itemId !== prior.itemId || row.turnId !== prior.turnId || row.text !== prior.text) continue;
      if (!row.questionAnswers) row.questionAnswers = prior.questionAnswers;
      else row.questionAnswers = row.questionAnswers.map(answer => {
        const match = prior.questionAnswers.find(a => a.id===answer.id && a.answer===answer.answer && a.question);
        return !answer.question && match ? {...answer,question:match.question} : answer;
      });
    }
  }
  const merged = [...retained, ...incoming].sort((a,b) => a.seq - b.seq).slice(-maxRows);
  let room = maxChars;
  const result = [];
  for (let i = merged.length - 1; i >= 0 && room > 0; i--) {
    const row = merged[i];
    if (row.text.length > room && result.length) break;
    const text = row.text.length > room ? row.text.slice(0, room - 12) + '…（离线节选）' : row.text;
    const saved = {...row, text};
    room -= text.length;
    for (const field of ['questionRecord','questionAnswers']) if (saved[field]) {
      const extra = JSON.stringify(saved[field]).length;
      if (extra > room || row.text !== text) delete saved[field];
      else room -= extra;
    }
    result.push(saved);
  }
  return result.reverse();
}

export function saveHistory(db, owner, session, window, codex = false) {
  if (!owner || !session || !window.ranges.length) return;
  const base = prefix(owner), index = base + '$recent', key = base + session;
  const rows = window.rows, ranges = window.ranges.map(r => ({...r}));
  // Read, merge and evict in one transaction, including when two windows are open.
  const store = db.transaction('device','readwrite').objectStore('device');
  const prior = store.get(key), recent = store.get(index);
  recent.onsuccess = () => {
    const order = [session, ...(recent.result || []).filter(id => id !== session)];
    store.put(cachedBody(prior.result || [], rows, ranges, codex), key);
    store.put(order.slice(0, maxSessions), index);
    for (const id of order.slice(maxSessions)) store.delete(base + id);
  };
}

export const historyKey = (owner, session) => prefix(owner) + session;
export function clearHistory(db, owner) {
  if (!owner) return;
  const base = prefix(owner);
  const store = db.transaction('device','readwrite').objectStore('device');
  store.delete(IDBKeyRange.bound(base, base + '\uffff'));
}
