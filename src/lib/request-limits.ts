export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 413 | 415; error: string };

export function hasJsonContentType(headers: Headers): boolean {
  const raw = headers.get('content-type');
  if (!raw) return false;
  const mediaType = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

/**
 * Reads a request body with a hard byte limit. Stopping the stream at the
 * limit prevents a large payload from being buffered in memory.
 */
export async function readBoundedTextBody(
  request: Request,
  options: { maxBytes: number; requireJson?: boolean }
): Promise<BoundedBodyResult> {
  const rawLength = request.headers.get('content-length');
  if (rawLength) {
    const parsed = Number(rawLength);
    if (Number.isFinite(parsed) && parsed > options.maxBytes) {
      return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
    }
  }

  let total = 0;
  const chunks: Uint8Array[] = [];
  if (request.body) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > options.maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, status: 413, error: 'PAYLOAD_TOO_LARGE' };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: 'INVALID_BODY' };
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(merged);

  if (options.requireJson && text.length > 0 && !hasJsonContentType(request.headers)) {
    return { ok: false, status: 415, error: 'UNSUPPORTED_MEDIA_TYPE' };
  }

  return { ok: true, text };
}
