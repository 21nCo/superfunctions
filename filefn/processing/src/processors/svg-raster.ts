import { createHash } from 'node:crypto';
import sharp, { type OutputInfo } from 'sharp';
import { CONTENT_TYPE_MISMATCH_ERROR, isSvgDocumentBytes, svgPrologEnd } from '../content-sniff.js';
import type { Processor, ProcessorInput, ProcessorOutputArtifact } from '../types.js';

const SUPPORTED_MIME_TYPES = ['image/svg+xml'];
const UNSUPPORTED_MIME_TYPE_ERROR = 'FILEFN_PROCESSING_UNSUPPORTED_MIME_TYPE';
const SVG_RENDER_FAILED_ERROR = 'FILEFN_PROCESSING_SVG_RENDER_FAILED';

const BASE_DENSITY = 72;
const MAX_DENSITY = 288;
const MAX_EDGE = 4096;
const FULL_EDGE = 2048;
const INPUT_OPTIONS = { limitInputPixels: MAX_EDGE ** 2 };
const THUMBNAILS = [
  ['small', 150],
  ['medium', 300],
  ['large', 600],
] as const;

function makeArtifact(
  kind: string,
  storageKey: string,
  { data, info }: { data: Buffer; info: OutputInfo },
): ProcessorOutputArtifact {
  return {
    kind,
    data,
    storageKey,
    mimeType: 'image/png',
    metadata: { width: info.width, height: info.height, format: 'png', sourceFormat: 'svg' },
  };
}

async function svgLongEdge(image: sharp.Sharp): Promise<number> {
  const { format, width, height } = await image.metadata();
  if (format !== 'svg' || !width || !height) {
    throw new Error(SVG_RENDER_FAILED_ERROR);
  }
  return Math.max(width, height);
}

export function createSvgRasterProcessor(): Processor {
  return {
    name: 'svg-raster',
    supportedMimeTypes: [...SUPPORTED_MIME_TYPES],

    async process(input: ProcessorInput, getData: () => Promise<Uint8Array>) {
      // The declared type is matched without case or parameters, as FileFn's upload policies match it.
      if (!SUPPORTED_MIME_TYPES.includes(input.mimeType.split(';')[0].trim().toLowerCase())) {
        return { success: false, artifacts: [], error: UNSUPPORTED_MIME_TYPE_ERROR };
      }

      try {
        const source = Buffer.from(await getData());
        const rootOffset = svgPrologEnd(source);
        if (!isSvgDocumentBytes(source, rootOffset)) {
          return { success: false, artifacts: [], error: CONTENT_TYPE_MISMATCH_ERROR };
        }

        // Discard the DTD and give librsvg only a buffer, with no base URL for external references.
        const svg = source.subarray(rootOffset);
        // Read dimensions without decoding pixels so large SVGs can be scaled before the pixel limit applies.
        const intrinsicEdge = await svgLongEdge(sharp(svg, { density: BASE_DENSITY, limitInputPixels: false }));
        const targetDensity = Math.max(BASE_DENSITY, Math.ceil(BASE_DENSITY * FULL_EDGE / intrinsicEdge));
        const canvasDensityLimit = Math.floor(BASE_DENSITY * MAX_EDGE / intrinsicEdge);
        const density = Math.min(MAX_DENSITY, targetDensity, canvasDensityLimit);
        if (density < 1) throw new Error(SVG_RENDER_FAILED_ERROR);
        const image = sharp(svg, { ...INPUT_OPTIONS, density });
        // Check both sides at the actual render density before decoding pixels.
        if (await svgLongEdge(image) > MAX_EDGE) throw new Error(SVG_RENDER_FAILED_ERROR);

        const resizeOptions = { fit: 'inside', withoutEnlargement: true } as const;
        const full = await image.resize(FULL_EDGE, FULL_EDGE, resizeOptions).png().toBuffer({ resolveWithObject: true });
        // A bounded key that names the file, version and source object, whatever the source key's length or shape.
        const digest = createHash('sha256').update(JSON.stringify([input.fileId, input.versionId, input.storageKey])).digest('hex').slice(0, 32);
        const baseKey = `svg-raster/${digest}`;
        const artifacts: ProcessorOutputArtifact[] = [];
        for (const [name, size] of THUMBNAILS) {
          const thumbnail = await sharp(full.data, INPUT_OPTIONS)
            .resize(size, size, resizeOptions)
            .png()
            .toBuffer({ resolveWithObject: true });
          artifacts.push(makeArtifact(`thumbnail-${name}`, `${baseKey}-thumb-${name}.png`, thumbnail));
        }
        artifacts.push(makeArtifact('render-full', `${baseKey}-render-full.png`, full));
        return { success: true, artifacts };
      } catch {
        return { success: false, artifacts: [], error: SVG_RENDER_FAILED_ERROR };
      }
    },
  };
}
