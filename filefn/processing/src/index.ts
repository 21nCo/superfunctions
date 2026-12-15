export type {
  Processor,
  ProcessorInput,
  ProcessorOutputArtifact,
  ProcessorResult,
  ProcessingConfig,
  ProcessingJobInput,
  ProcessingJobResult,
  ThumbnailConfig,
  ThumbnailSize,
  PdfPreviewConfig,
  CompressionConfig,
  OCRConfig,
  OCRProcessorProvider,
  OCRProviderRequest,
  OCRProviderResult,
  ImageTransformOperation,
  ImageTransformConfig,
  ResizeOptions,
  CropOptions,
  RotateOptions,
  VideoConfig,
  VideoMetadataRequest,
  VideoTranscodeOptions,
  VideoTranscodeRequest,
  VideoTranscodeResult,
  VideoPosterOptions,
  VideoPosterRequest,
  VideoProcessorProvider,
  AudioConfig,
  AudioMetadataRequest,
  AudioProcessorProvider,
  AudioTranscodeOptions,
  AudioTranscodeRequest,
  AudioTranscodeResult,
  AudioWaveformRequest,
  AudioWaveformResult,
} from './types.js';

export {
  createThumbnailProcessor,
  THUMBNAIL_SUPPORTED_MIME_TYPES,
} from './processors/thumbnail.js';

export { createSvgRasterProcessor } from './processors/svg-raster.js';

export {
  createPdfPreviewProcessor,
  PDF_PREVIEW_SUPPORTED_MIME_TYPES,
} from './processors/pdf-preview.js';

export {
  createCompressionProcessor,
  COMPRESSION_SUPPORTED_MIME_TYPES,
} from './processors/compression.js';

export {
  createOCRProcessor,
  OCR_SUPPORTED_MIME_TYPES,
} from './processors/ocr.js';
// Input checks for decoders: raster/PDF signatures and pinned ffmpeg demuxers.
// (The declared-type family check stays internal: it passes types outside its
// families unchecked, so it isn't a verification on its own.)
export {
  CONTENT_TYPE_MISMATCH_ERROR,
  MAX_INPUT_PIXELS,
  SHARP_INPUT_OPTIONS,
  assertRasterImage,
  ffmpegInputArgs,
  isRasterImageBytes,
  pdfStart,
} from './content-sniff.js';
export { createTesseractJsOCRProvider } from './providers/tesseract-ocr.js';

export {
  createImageTransformProcessor,
  IMAGE_TRANSFORM_SUPPORTED_MIME_TYPES,
} from './processors/image-transform.js';

export {
  createVideoProcessor,
  VIDEO_SUPPORTED_MIME_TYPES,
} from './processors/video.js';
export { createCommandVideoProvider } from './providers/video-command.js';

export {
  createAudioProcessor,
  AUDIO_SUPPORTED_MIME_TYPES,
} from './processors/audio.js';
export { createCommandAudioProvider } from './providers/audio-command.js';

// Also importable from `@filefn/processing/queues/cloudflare`, which a Worker
// can bundle without the sharp and tesseract.js processors above.
export {
  createCloudflareFlowFnProvider,
  createCloudflareQueueProducer,
  MAX_QUEUE_DELAY_SECONDS,
  PROCESSING_QUEUE_NAME,
} from './queues/cloudflare.js';
export type {
  CloudflareFlowFnProvider,
  CloudflareFlowFnQueue,
  CloudflareQueueBinding,
  CloudflareQueueContentType,
  CloudflareQueueProducerOptions,
  CloudflareQueueProducerSettings,
  CloudflareQueueSendOptions,
} from './queues/cloudflare.js';

export interface ProcessingPipeline {
  name: string;
  process(data: Uint8Array): Promise<Uint8Array>;
}

export function createPipeline(steps: ProcessingPipeline[]): ProcessingPipeline {
  return {
    name: 'composite',
    async process(data: Uint8Array): Promise<Uint8Array> {
      let result = data;
      for (const step of steps) {
        result = await step.process(result);
      }
      return result;
    },
  };
}

export function supportsProcessor(processor: { supportedMimeTypes: string[] }, mimeType: string): boolean {
  if (processor.supportedMimeTypes.includes('*/*')) {
    return true;
  }
  if (processor.supportedMimeTypes.includes(mimeType)) return true;
  // An entry naming a bare lowercase type also matches the declared type with other case or parameters.
  const essence = mimeType.split(';')[0].trim().toLowerCase();
  return processor.supportedMimeTypes.some((supported) => supported === essence && !supported.includes(';'));
}
