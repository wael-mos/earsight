import { isLooping, isUnusable, judge } from './caption-quality.ts';
import { CONFIDENT, type LanguageGuess, type LanguageProbabilities } from './language-lock.ts';
import { modelsFor, type ModelName } from './models.ts';
import type { Earlier, LanguageDetector, TranscribeRequest, Transcriber, Transcription } from './transcriber.ts';

export interface LoadedModels {
  cohere?: Transcriber;
  turbo?: Transcriber & LanguageDetector;
  small?: Transcriber & LanguageDetector;
}

export interface Captioned extends Transcription {
  model: ModelName;
  /** What it was captioned after, if anything. */
  earlier: Earlier | undefined;
}

/** Cohere cannot tell languages apart, so Whisper is loaded whenever the language is not chosen. */
export async function detectWith(loaded: LoadedModels, samples: Float32Array): Promise<LanguageProbabilities> {
  return (loaded.turbo ?? loaded.small)!.detectLanguage(samples);
}

/**
 * Captions with the best loaded model for the language. While the language is only a guess, that is Whisper.
 * After earlier phrases Cohere sometimes stops at once or loops, and then it gets the phrase alone. So does one with
 * repeated words, which were invented in some songs: words that were really repeated come out alone too.
 */
export async function transcribeWith(
  loaded: LoadedModels,
  choice: ModelName,
  { language, probability }: LanguageGuess,
  request: Omit<TranscribeRequest, 'language'> & { speed?: number },
): Promise<Captioned> {
  const model = choice === 'cohere' && probability < CONFIDENT ? 'turbo' : modelsFor(choice, language)[0];
  let result = await loaded[model]!.transcribe({ ...request, language });
  const { durationSeconds, speed } = request;
  let { earlier } = request;
  if (model === 'cohere' && earlier && (isLooping(result.tokens) || isUnusable(judge(result, durationSeconds, speed)))) {
    request.signal?.throwIfAborted();
    earlier = undefined;
    result = await loaded[model]!.transcribe({ ...request, language, earlier });
  }
  return { ...result, languageProbability: probability, model, earlier };
}
