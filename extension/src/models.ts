export interface ModelFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface ModelSource {
  repo: string;
  revision: string;
  files: ModelFile[];
}

export type ModelName = 'cohere' | 'turbo' | 'small';

/** Everything that is downloaded: the caption models and the one that takes music out. */
export type StoredModel = ModelName | 'separator';

const COHERE_LANGUAGES = new Set(['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh']);

/**
 * The models that a choice in the settings needs, starting with the one that captions now. Cohere must be told the
 * language and knows few of them, so Whisper Turbo detects it and captions all the others.
 */
export function modelsFor(choice: ModelName, language: string | undefined): [ModelName, ...ModelName[]] {
  if (choice !== 'cohere') return [choice];
  if (language === undefined) return ['turbo', 'cohere'];
  return [COHERE_LANGUAGES.has(language) ? 'cohere' : 'turbo'];
}

export const downloadBytes = (models: ModelName[]): number =>
  models.flatMap((model) => MODELS[model].files).reduce((sum, file) => sum + file.bytes, 0);

export const MODELS: Record<ModelName, ModelSource & { label: string }> = {
  cohere: {
    label: 'Most accurate',
    repo: 'danyalmalik/Cohere-Transcribe-2-ONNX-WebGPU',
    revision: '7a19d44abc48dff23bbb90e75f784c6ca5c517ab',
    files: [
      {
        path: 'cohere.json',
        bytes: 375,
        sha256: '8c036a059a855e98ed15d75e2cb831cc51dbbd6dc0b95531ffc52c7d70a25128',
      },
      {
        path: 'tokenizer.json',
        bytes: 1816684,
        sha256: 'e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5',
      },
      {
        path: 'encoder.onnx',
        bytes: 2834109,
        sha256: '0f8c51c233ac0b3f3c1e3e5aa896182a8311e36795387946108205241c6f559e',
      },
      {
        path: 'encoder.onnx.data',
        bytes: 1367790848,
        sha256: 'ed972050cf6f39b894b78797d7bfdeb535412bbec22df2917da0440e67d034f2',
      },
      {
        path: 'decoder.onnx',
        bytes: 94760310,
        sha256: '56c6aa5fa894d631e2e55cf26ced6b38386fa6f00cacd54281635af4c5b7f0c5',
      },
    ],
  },
  turbo: {
    label: 'Turbo',
    repo: 'onnx-community/whisper-large-v3-turbo',
    revision: '360ebcde2559d60bb474678be3c1de9ef347d01a',
    files: [
      {
        path: 'config.json',
        bytes: 1332,
        sha256: '35cd83669f75bc2867f3b3a4461850392d5e308cd6ea951c3700539883c28df1',
      },
      {
        path: 'generation_config.json',
        bytes: 3897,
        sha256: '16f95291d2f47c944d3c2b19390bba7965666555c1ea2a0bdc850d1fab45612f',
      },
      {
        path: 'vocab.json',
        bytes: 1036558,
        sha256: 'e2aa043ef015641d363d8288e7c241c85e36a5c761fb303598e0710233344387',
      },
      {
        path: 'onnx/encoder_model_fp16.onnx',
        bytes: 1274342603,
        sha256: 'fdadc70836e6b028fd5e580417c312208dad073d2d01e509e2d127c1373399d8',
      },
      {
        path: 'onnx/decoder_model_fp16.onnx',
        bytes: 344003183,
        sha256: '56026785e9d0ae5c93e76c5d5ac9560e0568051ff664fb56c3a9eb32745bd6c5',
      },
      {
        path: 'onnx/decoder_with_past_model_fp16.onnx',
        bytes: 317771757,
        sha256: 'e971827af2f12c152491e21594e9eecf5415ad568d6dc0d6fe794713dfbae815',
      },
    ],
  },
  small: {
    label: 'Small',
    repo: 'onnx-community/whisper-small',
    revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
    files: [
      {
        path: 'config.json',
        bytes: 2227,
        sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18',
      },
      {
        path: 'generation_config.json',
        bytes: 3893,
        sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0',
      },
      {
        path: 'vocab.json',
        bytes: 1036584,
        sha256: '50d6a919f0a0601d56a04eb583c780d18553aa388254ba3158eb6a00f13e2c1a',
      },
      {
        path: 'onnx/encoder_model_fp16.onnx',
        bytes: 176607756,
        sha256: '5549cd8666ff4b694ceb128bfa48b95bdcceec29075cf2c2212f90002cc058de',
      },
      {
        path: 'onnx/decoder_model_fp16.onnx',
        bytes: 307924740,
        sha256: 'bbf06f4be0e38b76d6cf107da618a554f311c406a873866000e23383131e3ba5',
      },
      {
        path: 'onnx/decoder_with_past_model_fp16.onnx',
        bytes: 279478163,
        sha256: '3a65cf85fdb5f77bda73bc22c360bc1de72b226f6c63dc3b0a0be17db640ac86',
      },
    ],
  },
};

export const SOURCES: Record<StoredModel, ModelSource> = {
  ...MODELS,
  separator: {
    repo: 'musetric/mel-band-roformer-duality-kara2-student-onnx',
    revision: '48a53200678a45f88e21dc1af957f1e4b55ba5ae',
    files: [
      {
        path: 'duality_kara2_student_core_t1100.onnx',
        bytes: 6230015,
        sha256: '86a884e0225233a7d77f88e60d9a7e2febdb0d386d19ddc9476fcf51ed858228',
      },
      {
        path: 'duality_kara2_student_core_t1100.onnx.data',
        bytes: 235400588,
        sha256: '176673d2446d8578976dd1a17ebca5fa0651dd23446967ff44fad5bf22c45d5c',
      },
    ],
  },
};
