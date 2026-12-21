import { queueIndexesBySort } from './playlistSort.js'

// "Chuỗi phát": danh sách video nạp sẵn vào trình phát YouTube để chính YouTube
// tự chuyển bài (và nhảy bài bằng playVideoAt) thay vì app nạp video mới từ code.
// iPhone chặn nạp video mới khi màn hình khóa, nhưng cho chuyển trong danh sách
// đã nạp. Giới hạn số bài để không vượt giới hạn danh sách của YouTube.
export const MAX_SEQUENCE_LENGTH = 50

function findQueueIndex(queue, track) {
  if (!track) return -1
  let index = track.key ? queue.findIndex((item) => item?.key === track.key) : -1
  if (index < 0 && track.videoId) index = queue.findIndex((item) => item?.kind === 'video' && item.videoId === track.videoId)
  return index
}

// Trả về { tracks, index, loop } hoặc null (khi đó phát kiểu cũ, từng video lẻ).
// - Tắt lặp: từ bài này tới cuối thứ tự đang hiển thị.
// - Lặp tất cả: từ bài này, hết vòng quay về đầu (loop) nếu nạp đủ cả danh sách.
// - Lặp 1 bài: chỉ bài này, loop.
// Dừng chuỗi trước một mục "playlist YouTube" (mục đó YouTube tự lo danh sách riêng).
export function buildPlaybackSequence(queue, track, { sort = 'latest', seed = 0, repeatMode = 'off', max = MAX_SEQUENCE_LENGTH } = {}) {
  const list = Array.isArray(queue) ? queue : []
  if (!track || track.kind !== 'video' || !track.videoId) return null
  const start = findQueueIndex(list, track)
  if (start < 0) return null
  if (repeatMode === 'one') return { tracks: [list[start]], index: 0, loop: true }
  const order = queueIndexesBySort(list, sort, seed)
  const position = order.indexOf(start)
  if (position < 0) return null
  const rotated = repeatMode === 'all'
    ? [...order.slice(position), ...order.slice(0, position)]
    : order.slice(position)
  const tracks = []
  for (const queueIndex of rotated) {
    const item = list[queueIndex]
    if (!item || item.kind !== 'video' || !item.videoId) break
    tracks.push(item)
    if (tracks.length >= max) break
  }
  const complete = tracks.length === rotated.length
  if (repeatMode === 'all') return { tracks, index: 0, loop: complete }
  return tracks.length >= 2 ? { tracks, index: 0, loop: false } : null
}

// Thứ tự videoId còn lại kể từ vị trí đang phát (vòng lại nếu có loop).
export function upcomingVideoIds(sequence) {
  if (!sequence?.tracks?.length) return []
  const position = Math.max(0, Math.min(sequence.position || 0, sequence.tracks.length - 1))
  const ids = sequence.tracks.map((item) => item.videoId)
  return sequence.loop ? [...ids.slice(position), ...ids.slice(0, position)] : ids.slice(position)
}

// Vị trí của bài trong chuỗi đang nạp (ưu tiên đúng mục hàng chờ, rồi tới videoId).
export function sequencePositionOf(sequence, track) {
  if (!sequence?.tracks?.length || !track) return -1
  let position = track.key ? sequence.tracks.findIndex((item) => item.key === track.key) : -1
  if (position < 0 && track.videoId) position = sequence.tracks.findIndex((item) => item.videoId === track.videoId)
  return position
}

// Còn bài phía sau trong chuỗi -> YouTube tự chuyển, app không được tự nạp bài.
export function sequenceContinuesAfter(sequence) {
  if (!sequence?.tracks?.length) return false
  return Boolean(sequence.loop) || (sequence.position || 0) < sequence.tracks.length - 1
}
