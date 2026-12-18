// SPDX-License-Identifier: MIT
/** Bounded reads of process output. @module */
import { SeparatorTransportError } from "./errors.ts";

/** Pass a byte stream through, failing once it exceeds the limit. */
export function limitBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  label: string,
): ReadableStream<Uint8Array> {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          throw new SeparatorTransportError(
            `${label} exceeded ${maxBytes} bytes.`,
          );
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** Read a byte stream as UTF-8 text, up to the limit. */
export async function readText(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
): Promise<string> {
  if (!stream) return "";
  return await new Response(
    limitBytes(stream, maxBytes, label) as ReadableStream<
      Uint8Array<ArrayBuffer>
    >,
  ).text();
}
