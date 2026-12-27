/** Cosine similarity above which two voices count as the same person. Tuned on labelled calls and debates. */
const SAME_VOICE = 0.475;
/** Enough to pick the closest voice for a few words, which never match as well as a whole phrase. */
const SIMILAR_VOICE = 0.3;
// Shorter speech says too little about a voice to remember it.
const MIN_LEARN_SECONDS = 1;

const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, i) => sum + value * b[i]!, 0);

function normalized(vector: Float32Array): Float32Array {
  const length = Math.sqrt(dot(vector, vector));
  return vector.map((value) => value / length);
}

/** Numbers the voices heard so far, in the order they first spoke. */
export class VoiceTracker {
  /** The sum of each voice's normalized embeddings. */
  private voices: Float32Array[] = [];

  reset(): void {
    this.voices = [];
  }

  /** The voice in so many seconds of speech, or undefined when they are too few to tell. */
  identify(embedding: Float32Array, speechSeconds: number, taken?: ReadonlySet<number | undefined>): number | undefined {
    return speechSeconds < MIN_LEARN_SECONDS ? this.guess(embedding, taken) : this.learn(embedding, taken);
  }

  /** The known voice that matches, if any. `taken` holds voices that it cannot be. */
  recognise(embedding: Float32Array, taken?: ReadonlySet<number | undefined>): number | undefined {
    return this.closest(embedding, SAME_VOICE, taken);
  }

  /** Like `recognise`, but for audio too short to match well. */
  guess(embedding: Float32Array, taken?: ReadonlySet<number | undefined>): number | undefined {
    return this.closest(embedding, SIMILAR_VOICE, taken);
  }

  private closest(
    embedding: Float32Array,
    minSimilarity: number,
    taken?: ReadonlySet<number | undefined>,
  ): number | undefined {
    const voice = normalized(embedding);
    let best: number | undefined;
    let bestSimilarity = minSimilarity;
    for (const [index, known] of this.voices.entries()) {
      if (taken?.has(index)) continue;
      const similarity = dot(normalized(known), voice);
      if (similarity >= bestSimilarity) {
        bestSimilarity = similarity;
        best = index;
      }
    }
    return best;
  }

  /** Like `recognise`, but learns from the embedding and gives an unknown voice a new number. */
  learn(embedding: Float32Array, taken?: ReadonlySet<number | undefined>): number {
    const voice = normalized(embedding);
    const index = this.recognise(embedding, taken) ?? this.voices.length;
    const known = this.voices[index];
    this.voices[index] = known ? known.map((value, i) => value + voice[i]!) : voice;
    return index;
  }
}
