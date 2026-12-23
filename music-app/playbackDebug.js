// "Hộp đen" của app nghe nhạc (chỉ trên iPhone/iPad): ghi lại app nạp gì cho
// YouTube (cả danh sách hay bài lẻ), nút nào được bấm trên màn hình khóa,
// trạng thái phát và lúc khóa/mở màn hình, rồi gửi về bảng playback_debug
// (trang web chỉ ghi được, không đọc được). Không ảnh hưởng việc phát nhạc.
import { SUPABASE_DEFAULTS } from '../src/lib/supabaseDefaults'

const IS_IOS = (() => {
  try {
    const ua = navigator.userAgent || ''
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  } catch { return false }
})()

const ENABLED = IS_IOS && typeof window !== 'undefined' && typeof fetch === 'function'
const STORE_KEY = 'music.debugPending'
const MAX_PENDING = 400
const MAX_PER_SEND = 150
const SESSION_ID = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let pending = []
let sending = false
let started = false

function store() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(pending.slice(-MAX_PENDING))) } catch { /* ignore */ }
}

export function debugLog(type, data) {
  if (!ENABLED || !started) return
  const event = { t: Date.now(), v: document.visibilityState, type }
  if (data !== undefined) event.d = data
  pending.push(event)
  if (pending.length > MAX_PENDING) pending = pending.slice(-MAX_PENDING)
  store()
}

export function flushDebug() {
  if (!ENABLED || sending || !pending.length) return
  const batch = pending.slice(0, MAX_PER_SEND)
  sending = true
  const body = JSON.stringify({
    session_id: SESSION_ID,
    app: `music:${location.host}`.slice(0, 32),
    ua: String(navigator.userAgent || '').slice(0, 400),
    events: batch,
  })
  fetch(`${SUPABASE_DEFAULTS.url}/rest/v1/playback_debug`, {
    method: 'POST',
    keepalive: body.length < 60000,
    headers: {
      apikey: SUPABASE_DEFAULTS.key,
      Authorization: `Bearer ${SUPABASE_DEFAULTS.key}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body,
  }).then((res) => {
    if (res.ok) { pending = pending.slice(batch.length); store() }
  }).catch(() => { /* gửi lại lần sau */ }).finally(() => { sending = false })
}

export function startPlaybackDebug() {
  if (!ENABLED || started) return
  started = true
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '[]')
    pending = Array.isArray(saved) ? saved : []
  } catch { pending = [] }
  debugLog('page-open', { standalone: Boolean(window.navigator.standalone) })
  document.addEventListener('visibilitychange', () => { debugLog('visibility', document.visibilityState); flushDebug() })
  window.addEventListener('pagehide', (e) => { debugLog('pagehide', { persisted: e.persisted }); flushDebug() })
  window.addEventListener('pageshow', (e) => { debugLog('pageshow', { persisted: e.persisted }); flushDebug() })
  setInterval(() => { if (document.visibilityState === 'visible') flushDebug() }, 15000)
  setTimeout(flushDebug, 3000)
}
