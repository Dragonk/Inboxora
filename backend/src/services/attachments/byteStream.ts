/** Decode base64/base64url in bounded, 4-aligned slices.
 *
 * The provider answers with one base64 string for the whole part. Decoding it
 * in one `Buffer.from` creates a second full copy; yielding slices instead lets
 * a download write each slice out and drop it, so only the provider's own
 * string remains for the lifetime of the request. */
export async function* decodeBase64Chunks(data: string, options: { urlSafe?: boolean; sliceBytes?: number } = {}): AsyncGenerator<Buffer> {
  const slice = Math.max(4, options.sliceBytes ?? 64 * 1024);
  const step = slice - (slice % 4);
  for (let offset = 0; offset < data.length; offset += step) {
    let piece = data.slice(offset, offset + step);
    if (options.urlSafe) piece = piece.replace(/-/g, '+').replace(/_/g, '/');
    // Padding is only legal at the very end; a shorter final slice may carry it.
    if (piece.includes('=') && offset + step < data.length) throw new Error('Invalid attachment encoding');
    yield Buffer.from(piece, 'base64');
  }
}

// Formats whose payload is already compressed: deflating them again only burns
// CPU for a few saved bytes, so the ZIP stores them instead.
const COMPRESSED_TYPE = /^(?:application\/(?:zip|gzip|x-gzip|7z-compressed|x-7z-compressed|x-rar-compressed|vnd\.rar|x-bzip2|x-xz|x-zstd|zstd|pdf|epub|ogg|webm)|image\/(?:jpe?g|png|gif|webp|avif|heic|heif)|audio\/|video\/)/i;

/** A MIME type whose bytes are already compressed (case-insensitive). */
export function isAlreadyCompressedType(type: string | null | undefined): boolean {
  return COMPRESSED_TYPE.test((type || '').trim());
}
