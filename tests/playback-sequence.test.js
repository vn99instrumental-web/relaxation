import test from 'node:test'
import assert from 'node:assert/strict'
import { buildPlaybackSequence, upcomingVideoIds, sequencePositionOf, sequenceContinuesAfter } from '../src/lib/playbackSequence.js'

const v = (key, addedAt) => ({ key, kind: 'video', videoId: `id-${key}`, title: key, addedAt })
// thứ tự "mới nhất": d(40) c(30) b(20) a(10)
const queue = [v('a', 10), v('b', 20), v('c', 30), v('d', 40)]

test('repeat off: from the chosen track to the end of the visible order', () => {
  const seq = buildPlaybackSequence(queue, queue[2], { repeatMode: 'off' })
  assert.deepEqual(seq.tracks.map((t) => t.key), ['c', 'b', 'a'])
  assert.equal(seq.index, 0)
  assert.equal(seq.loop, false)
})

test('repeat off on the last track falls back to single-video playback', () => {
  assert.equal(buildPlaybackSequence(queue, queue[0], { repeatMode: 'off' }), null)
})

test('repeat all: rotates to the start and loops when the whole queue fits', () => {
  const seq = buildPlaybackSequence(queue, queue[1], { repeatMode: 'all' })
  assert.deepEqual(seq.tracks.map((t) => t.key), ['b', 'a', 'd', 'c'])
  assert.equal(seq.loop, true)
})

test('repeat one: only the current track, looped', () => {
  const seq = buildPlaybackSequence(queue, queue[3], { repeatMode: 'one' })
  assert.deepEqual(seq.tracks.map((t) => t.key), ['d'])
  assert.equal(seq.loop, true)
})

test('follows name sort and stops before a YouTube-playlist entry', () => {
  const mixed = [v('a', 10), { key: 'p', kind: 'playlist', playlistId: 'PL1', title: 'b list', addedAt: 25 }, v('c', 30)]
  const seq = buildPlaybackSequence(mixed, mixed[2], { repeatMode: 'off' }) // c(30) p(25) a(10)
  assert.equal(seq, null) // chỉ còn 1 video trước mục playlist -> phát kiểu cũ
  const all = buildPlaybackSequence(mixed, mixed[2], { repeatMode: 'all' })
  assert.deepEqual(all.tracks.map((t) => t.key), ['c'])
  assert.equal(all.loop, false) // không nạp đủ vòng -> không tự lặp
})

test('caps the sequence length', () => {
  const many = Array.from({ length: 80 }, (_, i) => v(`t${i}`, i))
  const seq = buildPlaybackSequence(many, many[79], { repeatMode: 'off', max: 50 })
  assert.equal(seq.tracks.length, 50)
})

test('ignores unknown tracks and playlist-kind tracks', () => {
  assert.equal(buildPlaybackSequence(queue, v('zz', 1), {}), null)
  assert.equal(buildPlaybackSequence(queue, { kind: 'playlist', playlistId: 'x' }, {}), null)
})

test('position, upcoming ids and continuation', () => {
  const seq = { ...buildPlaybackSequence(queue, queue[3], { repeatMode: 'off' }), position: 1 } // d c b a
  assert.equal(sequencePositionOf(seq, queue[1]), 2)
  assert.equal(sequencePositionOf(seq, { videoId: 'id-a' }), 3)
  assert.deepEqual(upcomingVideoIds(seq), ['id-c', 'id-b', 'id-a'])
  assert.equal(sequenceContinuesAfter(seq), true)
  assert.equal(sequenceContinuesAfter({ ...seq, position: 3 }), false)
  assert.equal(sequenceContinuesAfter({ ...seq, position: 3, loop: true }), true)
  assert.deepEqual(upcomingVideoIds({ ...seq, position: 2, loop: true }), ['id-b', 'id-a', 'id-d', 'id-c'])
})
