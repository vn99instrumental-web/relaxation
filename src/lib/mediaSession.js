export const LOCK_SCREEN_ACTIONS = ['play', 'pause', 'previoustrack', 'nexttrack', 'seekto']
export const HIDDEN_LOCK_SCREEN_ACTIONS = ['seekbackward', 'seekforward']

function setAction(mediaSession, action, handler) {
  try {
    mediaSession.setActionHandler(action, handler)
  } catch {
    // Some browsers expose Media Session but do not support every action.
  }
}

export function registerLockScreenActions(mediaSession, handlers) {
  LOCK_SCREEN_ACTIONS.forEach((action) => setAction(mediaSession, action, handlers[action] || null))

  // Compact mobile lock screens have limited action slots. Removing the two
  // dedicated 10-second actions makes Previous/Next visible; seekto keeps the
  // system progress bar usable on platforms that expose it.
  HIDDEN_LOCK_SCREEN_ACTIONS.forEach((action) => setAction(mediaSession, action, null))
}

export function clearLockScreenActions(mediaSession) {
  const actions = [...LOCK_SCREEN_ACTIONS, ...HIDDEN_LOCK_SCREEN_ACTIONS]
  actions.forEach((action) => setAction(mediaSession, action, null))
}
// Vị trí bài cho thanh tiến trình trên màn hình khóa (kéo để tua). Hệ thống tự
// chạy tiếp thanh thời gian theo tốc độ phát, nên chỉ báo lại khi có thay đổi
// thật: đổi bài, biết được độ dài, phát/dừng, hoặc vị trí lệch (vừa tua, đang tải).
export function nextPositionState(last, { trackId = '', currentTime = 0, duration = 0, playing = false } = {}, nowMs = Date.now(), tolerance = 1.5) {
  const total = Number(duration) || 0
  if (!(total > 0)) return null
  const position = Math.min(Math.max(0, Number(currentTime) || 0), total)
  if (last) {
    const expected = Math.min(total, last.playing ? last.position + (nowMs - last.at) / 1000 : last.position)
    const same = last.trackId === trackId
      && Math.abs(last.duration - total) <= 0.5
      && last.playing === playing
      && Math.abs(expected - position) <= tolerance
    if (same) return null
  }
  return { trackId, duration: total, position, playing, at: nowMs }
}
