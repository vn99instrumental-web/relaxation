// "Hộp đen" phát nhạc trên iPhone/iPad: ghi lại chuyện gì xảy ra quanh lúc
// khóa màn hình (trạng thái trình phát YouTube, ẩn/hiện trang, nút màn hình
// khóa, các lần app tự phát lại) rồi gửi về bảng playback_debug (chỉ ghi được,
// không đọc được từ web). Mục đích: tìm vì sao nhạc dừng khi khóa màn.
// Không ảnh hưởng việc phát nhạc; lỗi gửi thì bỏ qua.
import { SUPABASE_DEFAULTS } from './supabaseDefaults.js'

const IS_IOS = (() => {
  try {
    const ua = navigator.userAgent || ''
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  } catch { return false }
})()

const ENABLED = IS_IOS && typeof window !== 'undefined' && typeof fetch === 'function'
const STORE_KEY = 'playbackDebug.pending'
const MAX_PENDING = 400
const MAX_PER_SEND = 150
const SESSION_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let appName = 'main'
let pending = []
let sending = false
let started = false

function loadStored() {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list : []
  } catch { return [] }
}
function store() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(pending.slice(-MAX_PENDING))) } catch { /* ignore */ }
}

export function debugLog(type, data) {
  if (!ENABLED) return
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
    app: appName,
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
    if (res.ok) {
      pending = pending.slice(batch.length)
      store()
    }
  }).catch(() => { /* gửi lại lần sau */ }).finally(() => { sending = false })
}

export function startPlaybackDebug(name = 'main') {
  if (!ENABLED || started) return
  started = true
  appName = name
  pending = loadStored()
  debugLog('page-open', { standalone: Boolean(window.navigator.standalone) })
  const onVisibility = () => {
    debugLog('visibility', document.visibilityState)
    flushDebug()
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', (e) => { debugLog('pagehide', { persisted: e.persisted }); flushDebug() })
  window.addEventListener('pageshow', (e) => { debugLog('pageshow', { persisted: e.persisted }); flushDebug() })
  window.addEventListener('blur', () => debugLog('blur'))
  window.addEventListener('focus', () => debugLog('focus'))
  document.addEventListener('freeze', () => debugLog('freeze'))
  document.addEventListener('resume', () => debugLog('resume'))
  setInterval(() => { if (document.visibilityState === 'visible') flushDebug() }, 15000)
  setTimeout(flushDebug, 3000)
}
