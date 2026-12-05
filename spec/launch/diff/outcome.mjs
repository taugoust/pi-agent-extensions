// Bookkeeping for one replay: the mismatches, the fields masked after a known one, and how
// many steps were replayed after each known rule.
//
// A known rule doesn't stop the trace. The adapter masks the field that diverged for that
// attempt and keeps comparing everything else. Attempt 0 stands for task wide fields, such as
// the name record.
export class Outcome {
  constructor(known) {
    this.known = known;
    this.mismatches = [];
    this.masked = new Map();
    this.continued = {};
    this.fresh = new Set();
  }

  // Records a mismatch and masks the field. Returns true when the trace may go on.
  report(step, rule, detail, attempt, field) {
    const known = this.known(rule);
    this.mismatches.push({ rule, step: step.index, move: step.move, detail, known });
    if (!known) return false;
    this.continued[rule] ??= 0;
    this.fresh.add(rule);
    if (attempt !== undefined) this.mask(attempt, field);
    return true;
  }

  mask(attempt, field) {
    const fields = this.masked.get(attempt) ?? new Set();
    fields.add(field);
    this.masked.set(attempt, fields);
  }

  isMasked(attempt, field) {
    return this.masked.get(attempt)?.has(field) === true;
  }

  // Counts one more step replayed after every known rule hit before this step.
  stepDone() {
    for (const rule of Object.keys(this.continued))
      if (!this.fresh.has(rule)) this.continued[rule]++;
    this.fresh.clear();
  }
}
