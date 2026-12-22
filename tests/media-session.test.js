import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearLockScreenActions,
  LOCK_SCREEN_ACTIONS,
  registerLockScreenActions,
} from '../src/lib/mediaSession.js'

test('lock screen prioritizes previous and next over ten-second seek actions', () => {
  const registered = new Map()
  const mediaSession = {
    setActionHandler(action, handler) { registered.set(action, handler) },
  }
  const handlers = Object.fromEntries(LOCK_SCREEN_ACTIONS.map((action) => [action, () => action]))

  registerLockScreenActions(mediaSession, handlers)

  assert.equal(registered.get('previoustrack'), handlers.previoustrack)
  assert.equal(registered.get('nexttrack'), handlers.nexttrack)
  assert.equal(registered.get('seekbackward'), null)
  assert.equal(registered.get('seekforward'), null)
  assert.equal(registered.get('seekto'), handlers.seekto)

  clearLockScreenActions(mediaSession)
  for (const handler of registered.values()) assert.equal(handler, null)
})
test('lock-screen position is reported only when something really changes', async () => {
  const { nextPositionState } = await import('../src/lib/mediaSession.js')
  // chưa biết độ dài bài -> chưa báo
  assert.equal(nextPositionState(null, { trackId: 'a', currentTime: 3, duration: 0, playing: true }, 0), null)
  // lần đầu biết độ dài -> báo
  const first = nextPositionState(null, { trackId: 'a', currentTime: 3, duration: 240, playing: true }, 1000)
  assert.deepEqual([first.duration, first.position, first.playing], [240, 3, true])
  // phát bình thường 2 giây sau, đúng nhịp -> không cần báo lại
  assert.equal(nextPositionState(first, { trackId: 'a', currentTime: 5, duration: 240, playing: true }, 3000), null)
  // tua tới 3:00 -> báo vị trí mới
  const seeked = nextPositionState(first, { trackId: 'a', currentTime: 180, duration: 240, playing: true }, 3000)
  assert.equal(seeked.position, 180)
  // dừng -> báo (để thanh đứng yên)
  assert.equal(nextPositionState(seeked, { trackId: 'a', currentTime: 180, duration: 240, playing: false }, 3100).playing, false)
  // đổi bài -> báo
  assert.equal(nextPositionState(seeked, { trackId: 'b', currentTime: 0, duration: 200, playing: true }, 3100).trackId, 'b')
  // vị trí không vượt quá độ dài
  assert.equal(nextPositionState(null, { trackId: 'a', currentTime: 999, duration: 240, playing: true }, 0).position, 240)
})
