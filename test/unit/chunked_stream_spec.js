/* Copyright 2026 KleiKodesh
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { ChunkedStream } from "../../src/core/chunked_stream.js";
import { MissingDataException } from "../../src/core/core_utils.js";

describe("chunked_stream", function () {
  const CHUNK = 16;

  function createFile(length) {
    const file = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      file[i] = (i * 31 + (i >> 8)) & 0xff;
    }
    return file;
  }

  function createRandom(seed) {
    // The "mulberry32" generator.
    return max => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };
  }

  // Comparing typed arrays with `toEqual` is slow.
  const isSame = (a, b) =>
    a.length === b.length && a.every((byte, i) => byte === b[i]);

  function receive(stream, file, beginChunk, endChunk) {
    const begin = beginChunk * CHUNK;
    stream.onReceiveData(begin, file.slice(begin, endChunk * CHUNK).buffer);
  }

  it("has no buffer for the whole file", function () {
    const file = createFile(1000);
    const stream = new ChunkedStream(file.length, CHUNK, null);
    receive(stream, file, 10, 12);

    expect(stream.length).toEqual(1000);
    expect(stream.bytes).toEqual(null);
    const segments = new Set(stream._segments.values());
    expect(
      Array.from(segments, segment => segment.bytes.buffer.byteLength)
    ).toEqual([2 * CHUNK]);
  });

  it("does not copy bytes that came together", function () {
    const file = createFile(1000);
    const stream = new ChunkedStream(file.length, CHUNK, null);
    receive(stream, file, 2, 6);

    const a = stream.getByteRange(33, 90),
      b = stream.getByteRange(40, 50);
    expect(a).toEqual(file.slice(33, 90));
    expect(a.buffer).toBe(b.buffer);
  });

  it("throws for the parts that are missing", function () {
    const file = createFile(1000);
    const stream = new ChunkedStream(file.length, CHUNK, null);
    receive(stream, file, 0, 2);

    expect(() => stream.getByteRange(20, 33)).toThrowError(
      MissingDataException
    );
    expect(() => stream.makeSubStream(32, 4)).toThrowError(
      MissingDataException
    );
    stream.pos = 31;
    expect(stream.getByte()).toEqual(file[31]);
    expect(() => stream.getByte()).toThrowError(MissingDataException);
    expect(stream.pos).toEqual(32);

    receive(stream, file, 2, 3);
    expect(stream.getByte()).toEqual(file[32]);
  });

  it("reads the same as the whole file, in any order of arrival", function () {
    for (let seed = 1; seed <= 40; seed++) {
      const random = createRandom(seed);
      const file = createFile(300 + random(700));
      const stream = new ChunkedStream(file.length, CHUNK, null);
      const { numChunks } = stream;
      let progressive = seed % 2 === 0;

      while (!stream.isDataLoaded) {
        if (progressive && random(2)) {
          const begin = stream.progressiveDataLength;
          const end = Math.min(file.length, begin + 1 + random(50));
          if (begin === end) {
            progressive = false;
            continue;
          }
          stream.onReceiveProgressiveData(file.slice(begin, end).buffer);
        } else {
          const begin = random(numChunks);
          receive(
            stream,
            file,
            begin,
            Math.min(numChunks, begin + 1 + random(5))
          );
        }

        for (let i = 0; i < 10; i++) {
          const begin = random(file.length),
            end = Math.min(file.length, begin + random(80));
          let bytes = null;
          try {
            bytes = stream.getByteRange(begin, end);
          } catch (ex) {
            expect(ex instanceof MissingDataException).toEqual(true);
          }
          if (bytes) {
            expect(isSame(bytes, file.slice(begin, end))).toEqual(true);
          }
        }
      }

      for (let i = 0; i < 20; i++) {
        const start = random(file.length - 1),
          length = 1 + random(file.length - start);
        const expected = file.slice(start, start + length);
        const subStream = stream.makeSubStream(start, length);
        expect(subStream.isDataLoaded).toEqual(true);

        const read = [];
        while (true) {
          if (random(4) === 0) {
            const some = subStream.peekBytes(1 + random(40));
            expect(
              isSame(
                some,
                expected.slice(read.length, read.length + some.length)
              )
            ).toEqual(true);
          }
          const byte = subStream.getByte();
          if (byte === -1) {
            break;
          }
          read.push(byte);
        }
        expect(isSame(read, expected)).toEqual(true);
        subStream.reset();
        expect(isSame(subStream.getBytes(), expected)).toEqual(true);

        const clone = subStream.clone();
        expect(clone.length).toEqual(length);
        expect(isSame(clone.getBytes(), expected)).toEqual(true);
      }
    }
  });
});
