import assert from 'node:assert/strict'
import test from 'node:test'
import { duration } from './media.mjs'

function movie(seconds, extended = false) {
  // The unused bytes of an mvhd box are enough for this pure header reader.
  const b = Buffer.alloc(40)
  b.write('mvhd', 0, 'ascii')
  if (extended) {
    b[4] = 1
    b.writeUInt32BE(1_000, 24)
    b.writeBigUInt64BE(BigInt(Math.round(seconds * 1_000)), 28)
  } else {
    b.writeUInt32BE(1_000, 16)
    b.writeUInt32BE(Math.round(seconds * 1_000), 20)
  }
  return b
}

test('MP4 durations round seconds and carry into minutes together', () => {
  assert.equal(duration(movie(59.49)), '0 min 59 s')
  assert.equal(duration(movie(59.5)), '1 min 0 s')
  assert.equal(duration(movie(60.49)), '1 min 0 s')
  assert.equal(duration(movie(60.5)), '1 min 1 s')
  assert.equal(duration(movie(275)), '4 min 35 s')
})

test('MP4 version-one durations have the same rounding', () => {
  assert.equal(duration(movie(119.5, true)), '2 min 0 s')
  assert.equal(duration(movie(275, true)), '4 min 35 s')
})
