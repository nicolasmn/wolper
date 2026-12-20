import { isUtf8 } from 'node:buffer'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import type { Request } from 'express'

// Ollama limits decoded bodies to 20 MiB and the decoder window to 8 MiB.
const MAX_DECODED_BYTES = 20 * 1024 * 1024
const MAX_ENCODED_BYTES = 21 * 1024 * 1024 // Allow for framing overhead.
const MAX_WINDOW_LOG = 23

export class EncodedBodyError extends Error {
  constructor(readonly status: 400 | 413 | 415, message: string) {
    super(message)
  }
}

function invalidZstdBody() {
  return new EncodedBodyError(400, 'Invalid zstd request body')
}

function bodyTooLarge() {
  return new EncodedBodyError(413, 'Compressed request body exceeds the size limit')
}

// Node 22/24 can silently accept a truncated frame and skip subsequent
// frames in the same chunk. Walk the frame boundaries (RFC 8878 §3.1)
// and give the built-in decoder exactly one complete frame per write.
function* zstdFrames(body: Buffer) {
  let offset = 0
  while (offset < body.length) {
    const start = offset
    if (offset + 5 > body.length) throw invalidZstdBody()
    const magic = body.readUInt32LE(offset)
    offset += 4
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (offset + 4 > body.length) throw invalidZstdBody()
      offset += 4 + body.readUInt32LE(offset)
      if (offset > body.length) throw invalidZstdBody()
      continue
    }
    if (magic !== 0xfd2fb528) throw invalidZstdBody()

    const descriptor = body[offset++]
    const singleSegment = (descriptor & 0x20) !== 0
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]
    const contentSizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >>> 6]
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes

    let lastBlock: boolean
    do {
      if (offset + 3 > body.length) throw invalidZstdBody()
      const header = body.readUIntLE(offset, 3)
      lastBlock = (header & 1) !== 0
      const blockType = (header >>> 1) & 3
      if (blockType === 3) throw invalidZstdBody()
      const blockSize = blockType === 1 ? 1 : header >>> 3 // RLE stores one byte.
      offset += 3 + blockSize
    } while (!lastBlock)

    if (descriptor & 4) offset += 4 // Content checksum.
    if (offset > body.length) throw invalidZstdBody()
    yield body.subarray(start, offset)
  }
}

export async function readZstdBody(req: Request, encoding: string, signal?: AbortSignal): Promise<Buffer> {
  try {
    if (encoding !== 'zstd' || typeof zlib.createZstdDecompress !== 'function') {
      throw new EncodedBodyError(415, 'Unsupported Content-Encoding')
    }

    const encoded: Buffer[] = []
    let encodedBytes = 0
    // Keep the connection available for a 413 if the wire body exceeds the cap.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      encodedBytes += chunk.length
      if (encodedBytes > MAX_ENCODED_BYTES) throw bodyTooLarge()
      encoded.push(chunk)
    }

    const decoder = zlib.createZstdDecompress({
      params: { [zlib.constants.ZSTD_d_windowLogMax]: MAX_WINDOW_LOG },
    })
    const raw = await pipeline(Readable.from(zstdFrames(Buffer.concat(encoded, encodedBytes))), decoder, async source => {
      const decoded: Buffer[] = []
      let decodedBytes = 0
      for await (const chunk of source) {
        decodedBytes += chunk.length
        if (decodedBytes > MAX_DECODED_BYTES) throw bodyTooLarge()
        decoded.push(chunk)
      }
      return Buffer.concat(decoded, decodedBytes)
    }, { signal })
    if (!isUtf8(raw)) throw invalidZstdBody()
    return raw
  } catch (error) {
    req.resume()
    if (error instanceof EncodedBodyError) throw error
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ZSTD_error_frameParameter_windowTooLarge') throw bodyTooLarge()
    throw invalidZstdBody()
  }
}
