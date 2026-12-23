/** Inverts GPT-2's byte-to-character mapping, which Whisper's vocabulary uses. */
function byteAlphabet(): Map<string, number> {
  const printable = (byte: number) =>
    (byte >= 33 && byte <= 126) || (byte >= 161 && byte <= 172) || byte >= 174;
  const alphabet = new Map<string, number>();
  let next = 256;
  for (let byte = 0; byte < 256; byte++) {
    alphabet.set(String.fromCodePoint(printable(byte) ? byte : next++), byte);
  }
  return alphabet;
}

/** The parts of a Hugging Face `tokenizer.json` that are needed to turn tokens into text. */
export interface PieceTokenizer {
  model: { vocab: Record<string, number> };
  added_tokens: { id: number }[];
}

/** For vocabularies that write a space as "▁" and a lone byte as "<0xE2>". Special tokens give no text. */
export function createPieceDetokenizer({ model, added_tokens }: PieceTokenizer): (tokens: number[]) => string {
  const pieces = new Map(Object.entries(model.vocab).map(([piece, id]) => [id, piece]));
  for (const { id } of added_tokens) pieces.delete(id);
  const encoder = new TextEncoder();
  return (tokens) => {
    const bytes = tokens.flatMap((token) => {
      const piece = pieces.get(token) ?? '';
      const byte = /^<0x([0-9A-F]{2})>$/.exec(piece);
      return byte ? [parseInt(byte[1]!, 16)] : [...encoder.encode(piece.replaceAll('▁', ' '))];
    });
    return new TextDecoder().decode(Uint8Array.from(bytes));
  };
}

export function createDetokenizer(vocab: Record<string, number>): (tokens: number[]) => string {
  const alphabet = byteAlphabet();
  const pieces = new Map(Object.entries(vocab).map(([piece, id]) => [id, piece]));
  return (tokens) => {
    const bytes = tokens.flatMap((token) => [...(pieces.get(token) ?? '')].map((char) => alphabet.get(char)!));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  };
}
