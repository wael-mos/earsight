/**
 * Runs one job at a time. Finished phrases come first and at most one waits; a newer one replaces it.
 * Previews of the phrase being spoken only use spare time and are cancelled when a finished phrase arrives.
 */
export class PhraseQueue<T> {
  private finished: T | undefined;
  private preview: T | undefined;
  private previewRun: AbortController | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly transcribe: (item: T) => Promise<void>,
    private readonly transcribePreview: (item: T, signal: AbortSignal) => Promise<void>,
    private readonly onReplaced: (item: T) => void,
  ) {}

  pushFinished(item: T): void {
    if (this.finished !== undefined) this.onReplaced(this.finished);
    this.finished = item;
    this.preview = undefined;
    this.previewRun?.abort();
    this.start();
  }

  pushPreview(item: T): void {
    this.preview = item;
    this.start();
  }

  /** Resolves once everything accepted so far has finished. */
  async idle(): Promise<void> {
    await this.running;
  }

  private start(): void {
    this.running ??= this.run().finally(() => (this.running = undefined));
  }

  private async run(): Promise<void> {
    for (;;) {
      if (this.finished !== undefined) {
        const item = this.finished;
        this.finished = undefined;
        await this.transcribe(item);
      } else if (this.preview !== undefined) {
        const item = this.preview;
        this.preview = undefined;
        this.previewRun = new AbortController();
        await this.transcribePreview(item, this.previewRun.signal);
        this.previewRun = undefined;
      } else {
        return;
      }
    }
  }
}
