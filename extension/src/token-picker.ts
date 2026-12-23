export interface SpecialTokens {
  eos_token_id: number;
  no_timestamps_token_id: number;
  begin_suppress_tokens: number[];
  suppress_tokens: number[];
}

/**
 * Greedy choice that follows Whisper's timestamp rules: times never go back, a closing timestamp is followed by
 * another timestamp or the end, and a timestamp wins when all timestamps together are likelier than the best
 * text token. At the end of a phrase the probability is spread over neighbouring times, so comparing single
 * tokens let a repeated last word win.
 */
export class TokenPicker {
  readonly firstTimestamp: number;
  private readonly endOfText: number;
  private readonly blocked: Uint8Array;
  private readonly blockedAtStart: Uint8Array;

  constructor(special: SpecialTokens) {
    this.endOfText = special.eos_token_id;
    this.firstTimestamp = special.no_timestamps_token_id + 1;
    this.blocked = new Uint8Array(this.firstTimestamp).fill(1, this.endOfText + 1);
    for (const id of special.suppress_tokens) this.blocked[id] = 1;
    this.blockedAtStart = this.blocked.slice();
    for (const id of special.begin_suppress_tokens) this.blockedAtStart[id] = 1;
  }

  /**
   * `previous` holds the tokens picked so far, after a prompt that ends with the opening timestamp. This runs for
   * every token over the whole vocabulary, so it avoids copies and callbacks.
   */
  pick(logits: Float32Array, previous: number[]): { token: number; logProbability: number } {
    const { firstTimestamp } = this;
    const blocked = previous.length === 0 ? this.blockedAtStart : this.blocked;
    const isTimestamp = (token: number) => token >= firstTimestamp;
    const afterTimestamp = isTimestamp(previous.at(-1) ?? firstTimestamp);
    const closed = afterTimestamp && !isTimestamp(previous.at(-2) ?? firstTimestamp);
    const lastTimestamp = previous.findLast(isTimestamp) ?? firstTimestamp;
    const textStart = closed ? this.endOfText : 0;
    const timestampStart = closed ? lastTimestamp : afterTimestamp ? logits.length : lastTimestamp + 1;

    let text = -1;
    let textPeak = -Infinity;
    for (let id = textStart; id < firstTimestamp; id++) {
      if (logits[id]! > textPeak && blocked[id] === 0) {
        text = id;
        textPeak = logits[id]!;
      }
    }
    let timestamp = -1;
    let timestampPeak = -Infinity;
    for (let id = timestampStart; id < logits.length; id++) {
      if (logits[id]! > timestampPeak) {
        timestamp = id;
        timestampPeak = logits[id]!;
      }
    }

    const peak = Math.max(textPeak, timestampPeak);
    let textSum = 0;
    for (let id = textStart; id < firstTimestamp; id++) {
      if (blocked[id] === 0) textSum += Math.exp(logits[id]! - peak);
    }
    let timestampSum = 0;
    for (let id = timestampStart; id < logits.length; id++) timestampSum += Math.exp(logits[id]! - peak);

    const total = Math.log(textSum + timestampSum);
    return timestampSum > Math.exp(textPeak - peak)
      ? { token: timestamp, logProbability: timestampPeak - peak - total }
      : { token: text, logProbability: textPeak - peak - total };
  }
}
