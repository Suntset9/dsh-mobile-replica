// Native pages cover inclusive raw event ranges. One event can produce several rows,
// including two identical images. Keep row positions inside each event intact.
export class HistoryWindow {
  groups = new Map();
  ranges = [];

  addPage(page, before) {
    const groups = new Map();
    for (const row of page.messages) {
      if (!groups.has(row.seq)) groups.set(row.seq, []);
      groups.get(row.seq).push(row);
    }
    for (const [seq, rows] of groups) this.groups.set(seq, rows);
    const end = before === undefined ? page.cursor : before - 1;
    const start = page.hasMore ? page.beforeSeq : 0;
    if (end === -1 && start === 0 && !this.ranges.length) {
      this.ranges.push({ start, end, through: end });
      return;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return;
    const ranges = [...this.ranges, { start, end, through: page.cursor }].sort((a, b) => a.start - b.start);
    this.ranges = [];
    for (const range of ranges) {
      const prev = this.ranges.at(-1);
      if (prev && range.start <= prev.end + 1) prev.end = Math.max(prev.end, range.end);
      else this.ranges.push({ ...range });
    }
  }

  addLive(row) {
    const rows = this.groups.get(row.seq) || [];
    const part = row.part ?? rows.length;
    if (rows[part]) return false;
    rows[part] = row;
    this.groups.set(row.seq, rows);
    // A live follow is contiguous from its snapshot up to this event.
    const tail = this.ranges.at(-1);
    if (tail) tail.end = Math.max(tail.end, row.seq);
    return true;
  }

  get rows() {
    return [...this.groups].sort(([a], [b]) => a - b).flatMap(([, rows]) => rows);
  }

  get older() {
    // After a long disconnect, fill the gap between the two known ranges first.
    const range = this.ranges.at(-1);
    return range?.start > 0 ? { beforeSeq: range.start, throughSeq: range.through } : null;
  }
}
