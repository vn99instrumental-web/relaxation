import { useEffect, useMemo, useState, useCallback, useRef, lazy, Suspense } from 'react'
import Scene from './components/Scene'
import FallingFx from './components/FallingFx'
import { hasWebGL } from './leaf-engine/quality'
import Player from './components/Player'
import Journal from './components/Journal'
import JournalLoginModal from './components/JournalLoginModal'
import Poems from './components/Poems'
import SettingsModal from './components/SettingsModal'
import Dock from './components/Dock'
import BirthdayWelcome from './components/BirthdayWelcome'
import { IconClose, IconImmersive, IconPrev, IconNext, IconPlay, IconPause } from './components/icons'
import { useYouTube } from './hooks/useYouTube'
import { useWakeLock } from './hooks/useWakeLock'
import { useGistSync } from './hooks/useGistSync'
import { useSupabaseRoom } from './hooks/useSupabaseRoom'
import { useSupabaseGallery } from './hooks/useSupabaseGallery'
import { useRoomSettings } from './hooks/useRoomSettings'
import { usePoems } from './hooks/usePoems'
import { load, save } from './lib/storage'
import { fetchVideoTitle } from './lib/youtube'
import { DEFAULT_BACKGROUNDS, DEFAULT_BG_ID, BUILTIN_SCENES } from './lib/backgrounds'
import { playlistNameForTrack } from './lib/trackPlaylist'
import { getTaglineContext, pickTagline } from './lib/taglines'
import { SUPABASE_DEFAULTS } from './lib/supabaseDefaults'
import { applyVideoTitles, collectPlaylistVideoIds } from './lib/playlistTitleSync'
import { adjacentQueueIndex, isLastInQueueOrder, queueIndexesBySort, sortTracksNewest, trackAddedTime } from './lib/playlistSort'
import { buildPlaybackSequence } from './lib/playbackSequence'
import { clearLockScreenActions, nextPositionState, registerLockScreenActions } from './lib/mediaSession'
import { isPhoneLikeDevice } from './lib/device'

// Tải LeafEngine (Three.js) theo yêu cầu — không nằm trong gói khởi động, nên
// không ảnh hưởng tốc độ mở trang hay trình phát nhạc.
const LeafEngine = lazy(() => import('./leaf-engine'))

// Hiệu ứng rơi giờ chọn NHIỀU loại cùng lúc -> lưu dạng mảng.
// Chuyển đổi giá trị cũ (chuỗi 'none'|'leaves'|'petals'|'both'|'rain') sang mảng.
const FX_ALL = ['leaves', 'petals', 'rain', 'drizzle']
function normalizeFx(v) {
  if (Array.isArray(v)) return v.filter((x) => FX_ALL.includes(x))
  if (v === 'both') return ['leaves', 'petals']
  if (FX_ALL.includes(v)) return [v]
  return [] // 'none' hoặc giá trị lạ
}

function boundedSetting(value, fallback) {
  if (value == null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.min(100, number)) : fallback
}

function queueSignature(arr) {
  return (arr || []).map((t) => [
    t.kind || '', t.videoId || t.playlistId || '', t.title || '',
    t.sourcePlaylistId || '', t.sourceTrackIndex ?? '', t.recordId || '', t.addedAt || '',
  ].join(':')).join('|')
}

function portableTrack(track) {
  if (!track) return null
  const { kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt } = track
  return { kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }
}

function sameTrack(a, b) {
  if (!a || !b || a.kind !== b.kind) return false
  return a.kind === 'playlist' ? a.playlistId === b.playlistId : a.videoId === b.videoId
}

let keySeed = 1
const nextKey = () => `t${keySeed++}-${Math.random().toString(36).slice(2, 6)}`
const nextRecordId = () => globalThis.crypto?.randomUUID?.() || `music-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

function normalizeQueueMetadata(tracks, updatedAt = Date.now()) {
  const list = Array.isArray(tracks) ? tracks : []
  const base = Number.isFinite(Date.parse(updatedAt)) ? Date.parse(updatedAt) : Date.now()
  return list.map((track, index) => ({
    ...track,
    recordId: track.recordId || nextRecordId(),
    // Dữ liệu cũ được backfill theo thứ tự đã thêm trong mảng: cuối mảng là mới nhất.
    addedAt: trackAddedTime(track, base - (list.length - 1 - index) * 1000),
  }))
}

// Đảm bảo MỌI bài trong mọi playlist đều có mốc addedAt ỔN ĐỊNH để luôn xếp
// được "mới nhất lên đầu" mà không bị lật thứ tự. Bài cũ (chưa có addedAt) được
// gán mốc nhỏ theo vị trí lưu (cuối mảng = mới hơn) — luôn nhỏ hơn bài thêm sau
// này (mốc thời gian thật), nên bài mới thêm luôn nổi lên trên. Không đổi thứ tự
// mảng lưu (chỉ thêm trường), nên các thao tác theo chỉ số vẫn đúng.
function withStablePlaylistOrder(playlists) {
  return (playlists || []).map((pl) => {
    const list = Array.isArray(pl.tracks) ? pl.tracks : []
    let changed = false
    const tracks = list.map((track, index) => {
      if (trackAddedTime(track, -1) > 0) return track
      changed = true
      return { ...track, addedAt: index + 1 }
    })
    return changed ? { ...pl, tracks } : pl
  })
}

// Các giao diện (độc lập với ảnh nền) — bộ màu từ thiết kế Stitch
const THEMES = [
  { id: 'dusk', label: 'Hoàng hôn' },
  { id: 'rain', label: 'Đêm mưa' },
  { id: 'film', label: 'Phim xưa' },
  { id: 'retro', label: 'Cam cháy' },   // retro 70s: cam cháy + mù tạt
  { id: 'rose', label: 'Hồng phai' },    // hồng phấn hoài cổ
  { id: 'plum', label: 'Tím hoài niệm' },// tím phai vintage
]
const THEME_IDS = THEMES.map((t) => t.id)

function trackFromParsed(p, title = '', addedAt = Date.now()) {
  if (p.type === 'playlist') {
    return { key: nextKey(), recordId: nextRecordId(), kind: 'playlist', playlistId: p.playlistId, title: title || 'Playlist YouTube', addedAt }
  }
  return { key: nextKey(), recordId: nextRecordId(), kind: 'video', videoId: p.videoId, title, addedAt }
}

export default function App() {
  const [musicActivated, setMusicActivated] = useState(false)
  const yt = useYouTube('yt-frame', musicActivated)

  const [queue, setQueue] = useState(() => normalizeQueueMetadata(load('vibe.queue', [])))
  const [index, setIndex] = useState(0)
  const [ytVolume, setYtVolume] = useState(100)
  const [localPlaylists, setLocalPlaylists] = useState(() => load('vibe.playlists', []))
  const [queueSort, setQueueSort] = useState('latest')
  const [queueRandomSeed, setQueueRandomSeed] = useState(0)
  const [repeatMode, setRepeatMode] = useState(() => {
    const mode = load('vibe.repeatMode', 'off')
    return ['off', 'one', 'all'].includes(mode) ? mode : 'off'
  })
  const [autoplay, setAutoplay] = useState(() => load('vibe.autoplay', true))
  const [defaultTrack, setDefaultTrack] = useState(() => load('vibe.defaultTrack', null))
  const [recentLimit, setRecentLimit] = useState(() => load('vibe.recentLimit', 10))
  // Bộ nhớ đệm TÊN bài theo videoId (dùng chung cho hàng chờ & mọi playlist,
  // để tên hiển thị đồng nhất ở mọi nơi và không mất khi tải lại trang).
  const [titles, setTitles] = useState(() => { const t = load('vibe.titleCache', {}); return t && typeof t === 'object' ? t : {} })
  const rememberTitle = useCallback((videoId, title) => {
    const name = (title || '').trim()
    if (!videoId || !name) return
    setTitles((cur) => (cur[videoId] === name ? cur : { ...cur, [videoId]: name }))
  }, [])

  const [scene, setScene] = useState(() => load('vibe.scene', 'fog'))
  const [userBgs, setUserBgs] = useState(() => load('vibe.userBgs', []))
  const [bgLabels, setBgLabels] = useState(() => load('vibe.bgLabels', {}))
  const [hiddenBg, setHiddenBg] = useState(() => load('vibe.hiddenBg', []))
  const [bgId, setBgId] = useState(() => load('vibe.bgId', DEFAULT_BG_ID))
  const [theme, setTheme] = useState(() => { // giao diện, độc lập ảnh nền
    const saved = load('vibe.theme', 'dusk')
    return THEME_IDS.includes(saved) ? saved : 'dusk' // theme cũ đã bỏ (vd 'morning') -> về Hoàng hôn
  })

  const [username, setUsername] = useState(() => load('vibe.username', ''))
  const [birthdayOpen, setBirthdayOpen] = useState(false)
  const birthdayEligible = ['dốc nhà làng', 'rừng thông', 'rt'].includes(String(username || '').trim().toLocaleLowerCase('vi-VN'))
  const [syncConfig, setSyncConfig] = useState(() =>
    load('vibe.sync', { token: '', gistId: '', roomName: 'Vibe Space Journal' }),
  )
  const [supaConfig, setSupaConfig] = useState(() =>
    load('vibe.supabase', SUPABASE_DEFAULTS),
  )

  // Điều khiển hiển thị: mặc định đóng hết để thấy trọn khung cảnh
  const [leftTab, setLeftTab] = useState(null)   // null | 'music'
  const [rightTab, setRightTab] = useState(null) // null | 'journal' | 'poems'
  const [musicView, setMusicView] = useState('now')
  const journalOpen = rightTab === 'journal'
  const poemsOpen = rightTab === 'poems'
  const [showVideo, setShowVideo] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [journalLoginOpen, setJournalLoginOpen] = useState(false)
  const [journalLoginTarget, setJournalLoginTarget] = useState('journal')
  const [uiHidden, setUiHidden] = useState(false)
  const [recentPlayback, setRecentPlayback] = useState(true)
  const phoneLikeDevice = useMemo(() => isPhoneLikeDevice(), [])
  const [mobileFxEnabled, setMobileFxEnabled] = useState(() => (
    phoneLikeDevice ? load('vibe.mobileFxEnabled', false) === true : true
  ))
  const [fx, setFx] = useState(() => normalizeFx(load('vibe.fx', ['leaves']))) // leaves|petals|rain
  const activeFx = useMemo(
    () => (phoneLikeDevice && !mobileFxEnabled ? [] : fx),
    [phoneLikeDevice, mobileFxEnabled, fx],
  )
  const [tagline, setTagline] = useState(() => pickTagline(activeFx))
  const taglineContextRef = useRef(getTaglineContext(activeFx))
  const setFxFromSettings = useCallback((nextFx) => {
    const normalized = normalizeFx(nextFx)
    if (phoneLikeDevice) setMobileFxEnabled(normalized.length > 0)
    setFx(normalized)
  }, [phoneLikeDevice])
  const [featuredPoemId, setFeaturedPoemId] = useState(null)
  const [localAdmin, setLocalAdmin] = useState(() => load('vibe.admin', false))
  const [keepAwake, setKeepAwake] = useState(() => load('vibe.keepAwake', true))
  const [seenTs, setSeenTs] = useState(() => load('vibe.seenTs', Date.now())) // mốc tin đã xem (máy mới: tính từ lúc mở, tránh báo dồn tin cũ như seenPoemTs)
  const [seenPoemTs, setSeenPoemTs] = useState(() => load('vibe.seenPoemTs', Date.now())) // mốc thơ đã xem
  const [seenHeartTs, setSeenHeartTs] = useState(() => load('vibe.seenHeartTs', Date.now()))
  const [fxSpeed, setFxSpeed] = useState(() => { const v = load('vibe.fxSpeed', 50); return typeof v === 'number' ? v : 50 }) // 0 chậm .. 100 nhanh
  const [fxDensity, setFxDensity] = useState(() => { const v = load('vibe.fxDensity', 50); return typeof v === 'number' ? v : 50 }) // 0 thưa .. 100 dày
  const [fxSize, setFxSize] = useState(() => { const v = load('vibe.fxSize', 50); return typeof v === 'number' ? v : 50 }) // 0 nhỏ .. 100 to
  const [fxPreset, setFxPreset] = useState(() => load('vibe.fxPreset', 'breeze')) // gió: calm|breeze|windy|storm
  const [fxWindDir, setFxWindDir] = useState(() => load('vibe.fxWindDir', 'auto')) // auto|right|left
  const [fxSwirl, setFxSwirl] = useState(() => { const v = load('vibe.fxSwirl', 50); return typeof v === 'number' ? v : 50 }) // độ chao lượn

  const gist = useGistSync({ ...syncConfig, username })
  const supa = useSupabaseRoom(supaConfig, username)
  const journal = supa.enabled ? supa.journal : gist
  const privatePoemAccess = Boolean(supa.enabled && journal.accessAllowed)
  const journalAccess = Boolean(supa.enabled && journal.accessAllowed && journal.isAdmin)
  const admin = supa.enabled ? journalAccess : localAdmin
  const gallery = useSupabaseGallery(supaConfig)
  const roomSettings = useRoomSettings(supaConfig, admin)
  const poemsApi = usePoems(supaConfig, username, poemsOpen && privatePoemAccess)
  const [roomHydrated, setRoomHydrated] = useState(false)
  const rawPlaylists = supa.enabled ? supa.playlists : localPlaylists
  // Chuẩn hoá addedAt để mọi playlist luôn xếp bài mới nhất lên đầu, ổn định.
  const playlists = useMemo(() => withStablePlaylistOrder(rawPlaylists), [rawPlaylists])

  const featuredPoem = useMemo(
    () => (poemsApi.poems || []).find((poem) => poem.id === featuredPoemId) || null,
    [poemsApi.poems, featuredPoemId],
  )

  const completeJournalLogin = useCallback((displayName) => {
    setUsername(displayName)
    setJournalLoginOpen(false)
    setRightTab(journalLoginTarget)
  }, [journalLoginTarget])

  const closeJournalLogin = useCallback(() => setJournalLoginOpen(false), [])

  const toggleRight = useCallback((tab) => {
    if ((tab === 'journal' || tab === 'poems') && !privatePoemAccess) {
      setJournalLoginTarget(tab)
      setJournalLoginOpen(true)
      return
    }
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches) setLeftTab(null)
    setRightTab((cur) => (cur === tab ? null : tab))
  }, [privatePoemAccess])

  useEffect(() => {
    if (!privatePoemAccess && rightTab === 'poems') setRightTab(null)
    if (!journalAccess && rightTab === 'journal') setRightTab(null)
  }, [journalAccess, privatePoemAccess, rightTab])

  // Số tin chưa xem (của người kia, mới hơn mốc đã xem)
  const unread = useMemo(() => {
    const msgs = journal.messages || []
    return msgs.filter((m) => m.user && m.user !== username && (m.ts || 0) > seenTs).length
  }, [journal.messages, username, seenTs])

  // Số bài Hoài Niệm mới (của người kia, chưa xem)
  const unreadPoems = useMemo(() => {
    const list = poemsApi.poems || []
    return list.filter((p) => p.author && p.author !== username && (p.ts || 0) > seenPoemTs).length
  }, [poemsApi.poems, username, seenPoemTs])
  const heartEvents = useMemo(() => (poemsApi.poems || []).flatMap((poem) =>
    (poem.comments || []).filter((item) => item.type === 'reaction' && item.emoji === '❤️' && item.author !== username)
      .map((item) => ({ ...item, poemId: poem.id }))), [poemsApi.poems, username])
  const latestHeartTs = useMemo(() => heartEvents.reduce((latest, item) => Math.max(latest, item.ts || 0), 0), [heartEvents])
  const unreadHearts = useMemo(() => heartEvents.filter((item) => (item.ts || 0) > seenHeartTs).length, [heartEvents, seenHeartTs])

  // Ảnh nền: dùng thư viện Supabase (chung 2 người) khi có; không thì dùng local.
  const localBackgrounds = useMemo(
    () => [...DEFAULT_BACKGROUNDS, ...userBgs].filter((b) => !hiddenBg.includes(b.id)),
    [userBgs, hiddenBg],
  )
  const useShared = gallery.enabled && gallery.ready
  // 3 chủ đề vintage LUÔN ghép sẵn ở đầu (asset nội bộ, không phụ thuộc Supabase).
  // Lọc trùng phòng khi thư viện Supabase còn dòng cũ trỏ /scenes/*.
  const backgrounds = useMemo(() => {
    const builtins = BUILTIN_SCENES.filter((s) => !hiddenBg.includes(s.id)) // cho phép ẩn/xóa chủ đề dựng sẵn
    const rest = (useShared ? gallery.items : localBackgrounds)
      .filter((b) => !BUILTIN_SCENES.some((s) => s.id === b.id) && !(b.url || '').startsWith('/scenes/'))
    return [...builtins, ...rest].map((b) => (bgLabels[b.id] ? { ...b, label: bgLabels[b.id] } : b))
  }, [useShared, gallery.items, localBackgrounds, hiddenBg, bgLabels])
  const currentBg = backgrounds.find((b) => b.id === bgId) || backgrounds.find((b) => b.url) || backgrounds[0]

  const supaRef = useRef(supa); supaRef.current = supa
  const galleryRef = useRef(gallery); galleryRef.current = gallery
  const sharedRef = useRef(useShared); sharedRef.current = useShared
  const playlistsRef = useRef(playlists); playlistsRef.current = playlists
  const queueRef = useRef(queue); queueRef.current = queue
  const indexRef = useRef(index); indexRef.current = index

  // A queue loaded from one saved playlist is a live view of that playlist.
  // Keep it aligned with Supabase/local realtime updates while preserving the
  // currently playing track whenever that track still exists.
  useEffect(() => {
    if (!queue.length) return
    const sourcePlaylistId = queue[0]?.sourcePlaylistId
    if (!sourcePlaylistId || !queue.every((track) => track.sourcePlaylistId === sourcePlaylistId)) return
    const sourcePlaylist = playlists.find((playlist) => playlist.id === sourcePlaylistId)
    if (!sourcePlaylist) return

    const syncedQueue = sortTracksNewest(sourcePlaylist.tracks).map(({ track, originalIndex }) => ({
      key: nextKey(),
      ...track,
      sourcePlaylistId: sourcePlaylist.id,
      sourcePlaylistName: sourcePlaylist.name,
      sourceTrackIndex: originalIndex,
    }))
    if (queueSignature(syncedQueue) === queueSignature(queue)) return

    const currentQueueIndex = Math.max(0, Math.min(indexRef.current, queue.length - 1))
    const currentTrack = queue[currentQueueIndex]
    const matchingIndex = currentTrack ? syncedQueue.findIndex((track) => sameTrack(track, currentTrack)) : -1
    const nextIndex = matchingIndex >= 0 ? matchingIndex : Math.min(currentQueueIndex, Math.max(0, syncedQueue.length - 1))
    setQueue(syncedQueue)
    indexRef.current = nextIndex
    setIndex(nextIndex)
    if (currentTrack && matchingIndex < 0) {
      if (syncedQueue[nextIndex]) setTimeout(() => yt.playTrack(syncedQueue[nextIndex]), 0)
      else setTimeout(() => yt.stop(), 0)
    }
  }, [playlists, queue, index, yt])

  useEffect(() => save('vibe.queue', queue), [queue])
  useEffect(() => save('vibe.repeatMode', repeatMode), [repeatMode])
  useEffect(() => save('vibe.playlists', localPlaylists), [localPlaylists])
  useEffect(() => save('vibe.autoplay', autoplay), [autoplay])
  useEffect(() => save('vibe.defaultTrack', defaultTrack), [defaultTrack])
  useEffect(() => save('vibe.recentLimit', recentLimit), [recentLimit])
  useEffect(() => save('vibe.titleCache', titles), [titles])

  // Tự lấy TÊN cho các bài còn thiếu (trong hàng chờ + mọi playlist) qua oEmbed,
  // theo lô, mỗi videoId chỉ thử một lần/phiên. Không ghi vào playlist đã lưu
  // (tránh làm xáo trộn thứ tự do updated_at), chỉ nạp vào bộ nhớ đệm để hiển thị.
  const triedTitlesRef = useRef(new Set())
  useEffect(() => {
    const ids = []
    const seen = new Set()
    const consider = (t) => {
      if (t?.kind === 'video' && t.videoId && !t.title
        && !titles[t.videoId] && !triedTitlesRef.current.has(t.videoId) && !seen.has(t.videoId)) {
        seen.add(t.videoId); ids.push(t.videoId)
      }
    }
    ;(queue || []).forEach(consider)
    ;(playlists || []).forEach((pl) => (pl.tracks || []).forEach(consider))
    if (!ids.length) return undefined
    let cancelled = false
    const controller = new AbortController()
    const batch = ids.slice(0, 30)
    batch.forEach((id) => triedTitlesRef.current.add(id))
    ;(async () => {
      const found = {}
      for (const id of batch) {
        if (cancelled) break
        const name = await fetchVideoTitle(id, controller.signal)
        if (name) found[id] = name
      }
      if (!cancelled && Object.keys(found).length) setTitles((prev) => ({ ...prev, ...found }))
    })()
    return () => { cancelled = true; controller.abort() }
  }, [queue, playlists, titles])
  useEffect(() => save('vibe.supabase', supaConfig), [supaConfig])
  useEffect(() => save('vibe.ytVolume', ytVolume), [ytVolume])
  useEffect(() => save('vibe.scene', scene), [scene])
  useEffect(() => save('vibe.bgId', bgId), [bgId])
  useEffect(() => save('vibe.theme', theme), [theme])
  useEffect(() => save('vibe.userBgs', userBgs), [userBgs])
  useEffect(() => save('vibe.bgLabels', bgLabels), [bgLabels])
  useEffect(() => save('vibe.hiddenBg', hiddenBg), [hiddenBg])
  useEffect(() => save('vibe.username', username), [username])
  useEffect(() => save('vibe.sync', syncConfig), [syncConfig])
  useEffect(() => { if (!supa.enabled) save('vibe.admin', localAdmin) }, [localAdmin, supa.enabled])
  useEffect(() => save('vibe.keepAwake', keepAwake), [keepAwake])
  useEffect(() => save('vibe.seenTs', seenTs), [seenTs])
  useEffect(() => save('vibe.seenPoemTs', seenPoemTs), [seenPoemTs])
  useEffect(() => save('vibe.seenHeartTs', seenHeartTs), [seenHeartTs])
  useEffect(() => save('vibe.fx', fx), [fx])
  useEffect(() => {
    if (phoneLikeDevice) save('vibe.mobileFxEnabled', mobileFxEnabled)
  }, [phoneLikeDevice, mobileFxEnabled])
  useEffect(() => save('vibe.fxSpeed', fxSpeed), [fxSpeed])
  useEffect(() => save('vibe.fxDensity', fxDensity), [fxDensity])
  useEffect(() => save('vibe.fxSize', fxSize), [fxSize])
  useEffect(() => save('vibe.fxPreset', fxPreset), [fxPreset])
  useEffect(() => save('vibe.fxWindDir', fxWindDir), [fxWindDir])
  useEffect(() => save('vibe.fxSwirl', fxSwirl), [fxSwirl])

  // Giữ màn hình sáng khi đang phát (để nhạc không bị ngắt khi máy tự khóa)
  useWakeLock(keepAwake && yt.playing)

  // Chỉ chọn câu mới khi chuyển khung giờ hoặc đổi hiệu ứng mưa/lá.
  // Kiểm tra 30s/lần để không bỏ lỡ mốc giờ khi trang đang mở lâu.
  useEffect(() => {
    const updateTaglineIfNeeded = () => {
      const context = getTaglineContext(activeFx)
      if (context === taglineContextRef.current) return
      taglineContextRef.current = context
      setTagline((previous) => pickTagline(activeFx, { previous }))
    }
    updateTaglineIfNeeded()
    const timer = setInterval(updateTaglineIfNeeded, 30_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') updateTaglineIfNeeded()
    }
    window.addEventListener('focus', updateTaglineIfNeeded)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', updateTaglineIfNeeded)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [activeFx])

  // Mỗi lần mở/reload trang chọn một đoạn từ Góc Hoài Niệm. Nếu có nhiều bài,
  // tránh lặp lại bài đã hiện ở lần truy cập ngay trước đó.
  const featuredPoemPickedRef = useRef(false)
  useEffect(() => {
    const list = poemsApi.poems || []
    if (!list.length) { setFeaturedPoemId(null); return }
    if (featuredPoemPickedRef.current && list.some((poem) => poem.id === featuredPoemId)) return
    const previousId = load('vibe.featuredPoemId', '')
    const candidates = list.length > 1 ? list.filter((poem) => poem.id !== previousId) : list
    const next = candidates[Math.floor(Math.random() * candidates.length)] || list[0]
    featuredPoemPickedRef.current = true
    setFeaturedPoemId(next.id)
    save('vibe.featuredPoemId', next.id)
  }, [poemsApi.poems, featuredPoemId])

  // Mở nhật ký -> đánh dấu đã xem hết; xin quyền thông báo (cần thao tác người dùng)
  useEffect(() => {
    if (!journalOpen) return
    const msgs = journal.messages || []
    if (msgs.length) setSeenTs(msgs[msgs.length - 1].ts || Date.now())
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { Notification.requestPermission() } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [journalOpen])

  // Có tin MỚI: nếu đang xem -> đánh dấu đã xem; nếu không -> hiện thông báo hệ thống
  const prevMsgLenRef = useRef((journal.messages || []).length)
  useEffect(() => {
    const msgs = journal.messages || []
    const prev = prevMsgLenRef.current
    prevMsgLenRef.current = msgs.length
    if (msgs.length <= prev) return
    const last = msgs[msgs.length - 1]
    if (!last) return
    if (last.user === username) { setSeenTs(last.ts || Date.now()); return }
    const viewing = journalOpen && (typeof document === 'undefined' || document.visibilityState === 'visible')
    if (viewing) { setSeenTs(last.ts || Date.now()); return }
    // chỉ báo cho tin thực sự mới (tránh báo khi vừa tải trang)
    if (Date.now() - (last.ts || 0) > 60000) return
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification('Dưới Tán Thông 💌', { body: `${last.user}: ${last.text}`, tag: 'hienmua-chat', renotify: true }) } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [journal.messages, journalOpen, username])

  // Mở Góc Hoài Niệm -> đánh dấu đã xem hết (mốc = bài mới nhất)
  useEffect(() => {
    if (!poemsOpen) return
    const list = poemsApi.poems || []
    if (list.length) setSeenPoemTs(Math.max(seenPoemTs, list[0].ts || Date.now()))
    if (latestHeartTs) setSeenHeartTs((current) => Math.max(current, latestHeartTs))
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { Notification.requestPermission() } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poemsOpen, poemsApi.poems, latestHeartTs])

  // Có THƠ MỚI: đang xem -> đánh dấu đã xem; không -> thông báo hệ thống (title tự cập nhật)
  const prevPoemLenRef = useRef((poemsApi.poems || []).length)
  useEffect(() => {
    const list = poemsApi.poems || []
    const prev = prevPoemLenRef.current
    prevPoemLenRef.current = list.length
    if (list.length <= prev) return          // chỉ báo khi có bài MỚI (bỏ qua sửa/xoá/bình luận)
    const latest = list[0]                    // thơ sắp xếp mới nhất trước
    if (!latest) return
    if (latest.author === username) { setSeenPoemTs(latest.ts || Date.now()); return }
    const viewing = poemsOpen && (typeof document === 'undefined' || document.visibilityState === 'visible')
    if (viewing) { setSeenPoemTs(latest.ts || Date.now()); return }
    if (Date.now() - (latest.ts || 0) > 60000) return  // tránh báo dồn khi vừa tải trang
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification('Dưới Tán Thông ✍️', { body: `Có một hoài niệm mới: ${latest.title || latest.body?.slice(0, 40) || ''}`, tag: 'hienmua-poem', renotify: true }) } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [poemsApi.poems, poemsOpen, username])

  const prevHeartTsRef = useRef(latestHeartTs)
  useEffect(() => {
    const previous = prevHeartTsRef.current
    prevHeartTsRef.current = latestHeartTs
    if (!latestHeartTs || latestHeartTs <= previous) return
    const viewing = poemsOpen && (typeof document === 'undefined' || document.visibilityState === 'visible')
    if (viewing) { setSeenHeartTs(latestHeartTs); return }
    if (Date.now() - latestHeartTs > 60000) return
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification('Dưới Tán Thông ❤️', { body: 'Có người vừa thả tim một hoài niệm.', tag: 'hienmua-poem-heart', renotify: true }) } catch { /* ignore */ }
    }
  }, [latestHeartTs, poemsOpen])

  // Nhắc số tin/thơ chưa xem ngay trên tiêu đề tab
  useEffect(() => {
    const total = unread + unreadPoems + unreadHearts
    document.title = total > 0 ? `(${total}) Dưới Tán Thông` : 'Dưới Tán Thông — Đà Lạt trong sương'
  }, [unread, unreadPoems, unreadHearts])

  const playAt = useCallback((i) => {
    setRecentPlayback(false)
    setQueue((q) => {
      const t = q[i]
      if (t) { indexRef.current = i; setIndex(i); yt.playTrack(t) }
      return q
    })
  }, [yt])

  const playRecentAt = useCallback((i) => {
    setRecentPlayback(true)
    setQueue((q) => {
      const track = q[i]
      if (track) { indexRef.current = i; setIndex(i); yt.playTrack(track) }
      return q
    })
  }, [yt])

  // Chạm 1 bài trong "Mới đăng" (gộp từ mọi playlist): nếu đã có trong hàng chờ
  // thì phát ngay bài đó; nếu chưa, thêm vào cuối hàng chờ rồi phát. Bỏ liên kết
  // playlist nguồn để chỉ thêm đúng 1 bài (không tự kéo cả playlist vào hàng chờ).
  const playFromLibrary = useCallback((track) => {
    if (!track) return
    setRecentPlayback(true)
    setQueue((q) => {
      const existing = q.findIndex((t) => sameTrack(t, track))
      if (existing >= 0) {
        indexRef.current = existing; setIndex(existing)
        setTimeout(() => yt.playTrack(q[existing]), 0)
        return q
      }
      const { sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, ...rest } = portableTrack(track)
      const nt = { key: nextKey(), ...rest }
      const nq = [...q, nt]
      indexRef.current = nq.length - 1; setIndex(nq.length - 1)
      setTimeout(() => yt.playTrack(nt), 0)
      return nq
    })
  }, [yt])

  const setOpeningTrack = useCallback((track) => { setRecentPlayback(true); setDefaultTrack(portableTrack(track)) }, [])
  const clearOpeningTrack = useCallback(() => setDefaultTrack(null), [])

  const onAddMany = useCallback((parsedList) => {
    const list = Array.isArray(parsedList) ? parsedList : [parsedList]
    setQueue((q) => {
      const stamp = Date.now()
      const newTracks = list.map((p, offset) => trackFromParsed(p, '', stamp + offset))
      const nq = [...q, ...newTracks]
      if (q.length === 0 && newTracks.length) {
        setIndex(0)
        setTimeout(() => yt.playTrack(newTracks[0]), 0)
      }
      if (roomSettings.enabled && roomSettings.ready && roomHydrated) {
        const shared = nq.map(({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }) => ({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }))
        setTimeout(() => roomSettings.saveShared({ queue: shared, q_index: q.length ? indexRef.current : 0 }), 0)
      }
      return nq
    })
  }, [yt, roomSettings, roomHydrated])

  const onClear = useCallback(() => { setQueue([]); setIndex(0); yt.stop() }, [yt])

  // ---- Playlist: lưu / tải / xóa (Supabase khi bật, không thì localStorage) ----
  const savePlaylist = useCallback((name) => {
    setQueue((q) => {
      if (!q.length) return q
      const tracks = sortTracksNewest(q).map(({ track }) => portableTrack(track))
      const nm = name || 'Playlist mới'
      if (supaRef.current.enabled) {
        supaRef.current.savePlaylistRow(nm, tracks)
      } else {
        const pl = { id: `pl${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name: nm, tracks, ts: Date.now() }
        setLocalPlaylists((list) => [pl, ...list])
      }
      return q
    })
  }, [])

  const loadPlaylist = useCallback((id, mode = 'replace') => {
    const pl = playlistsRef.current.find((p) => p.id === id)
    if (!pl) return
    if (mode !== 'append') setRecentPlayback(false)
    const tracks = sortTracksNewest(pl.tracks).map(({ track, originalIndex }) => ({
      key: nextKey(), ...track, sourcePlaylistId: pl.id, sourcePlaylistName: pl.name, sourceTrackIndex: originalIndex,
    }))
    setQueue((q) => {
      const nq = mode === 'append' ? [...q, ...tracks] : tracks
      if ((mode !== 'append' || q.length === 0) && nq[0]) {
        indexRef.current = 0
        setIndex(0)
        setTimeout(() => yt.playTrack(nq[0]), 0)
      }
      return nq
    })
  }, [yt])

  const deletePlaylist = useCallback((id) => {
    if (supaRef.current.enabled) supaRef.current.deletePlaylistRow(id)
    else setLocalPlaylists((list) => list.filter((p) => p.id !== id))
  }, [])

  const renamePlaylist = useCallback((id, name) => {
    if (supaRef.current.enabled) supaRef.current.renamePlaylistRow(id, name)
    else setLocalPlaylists((list) => list.map((p) => (p.id === id ? { ...p, name, ts: Date.now() } : p)))
  }, [])

  const importPlaylists = useCallback(async (incoming, mode = 'merge') => {
    if (!admin) throw new Error('Cần bật quyền admin để khôi phục playlist.')
    const source = Array.isArray(incoming) ? incoming : []
    if (supaRef.current.enabled) {
      const result = await supaRef.current.importPlaylistRows(source, { replace: mode === 'replace' })
      if (!result?.ok) throw new Error(result?.error || 'Không thể khôi phục playlist dùng chung.')
      return result.count
    }

    const stamp = Date.now()
    const restored = source.map((playlist, offset) => ({
      id: `pl${stamp + offset}-${Math.random().toString(36).slice(2, 8)}`,
      name: playlist.name,
      tracks: playlist.tracks,
      ts: stamp + offset,
    }))
    setLocalPlaylists((current) => mode === 'replace' ? restored : [...restored, ...current])
    return restored.length
  }, [admin])

  const syncPlaylistTitles = useCallback(async (onProgress) => {
    if (!admin) throw new Error('Chỉ admin mới có thể đồng bộ tên bài hát.')

    const videoIds = collectPlaylistVideoIds(queueRef.current, playlistsRef.current)
    if (!videoIds.length) {
      return { totalVideos: 0, fetchedTitles: 0, updatedTracks: 0, failedVideos: 0, failedPlaylists: 0 }
    }

    const fetchedTitles = {}
    let cursor = 0
    let completed = 0
    const worker = async () => {
      while (cursor < videoIds.length) {
        const current = cursor
        cursor += 1
        const videoId = videoIds[current]
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 12000)
        let title = ''
        try {
          title = await fetchVideoTitle(videoId, controller.signal)
        } finally {
          clearTimeout(timeout)
        }
        if (title) fetchedTitles[videoId] = title
        completed += 1
        onProgress?.({ completed, total: videoIds.length })
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, videoIds.length) }, worker))

    if (Object.keys(fetchedTitles).length) {
      setTitles((current) => ({ ...current, ...fetchedTitles }))
    }

    let updatedTracks = 0
    let failedPlaylists = 0
    const queueResult = applyVideoTitles(queueRef.current, fetchedTitles)
    if (queueResult.updatedCount) {
      updatedTracks += queueResult.updatedCount
      setQueue(queueResult.tracks)
    }

    if (supaRef.current.enabled) {
      for (const snapshot of playlistsRef.current) {
        const current = playlistsRef.current.find((playlist) => playlist.id === snapshot.id)
        if (!current) continue
        const result = applyVideoTitles(current.tracks, fetchedTitles)
        if (!result.updatedCount) continue
        const saved = await supaRef.current.updatePlaylistRow(current.id, result.tracks)
        if (saved?.ok) updatedTracks += result.updatedCount
        else failedPlaylists += 1
      }
    } else {
      const updates = new Map()
      playlistsRef.current.forEach((playlist) => {
        const result = applyVideoTitles(playlist.tracks, fetchedTitles)
        if (!result.updatedCount) return
        updates.set(playlist.id, result.tracks)
        updatedTracks += result.updatedCount
      })
      if (updates.size) {
        setLocalPlaylists((current) => current.map((playlist) => (
          updates.has(playlist.id) ? { ...playlist, tracks: updates.get(playlist.id), ts: Date.now() } : playlist
        )))
      }
    }

    return {
      totalVideos: videoIds.length,
      fetchedTitles: Object.keys(fetchedTitles).length,
      updatedTracks,
      failedVideos: videoIds.length - Object.keys(fetchedTitles).length,
      failedPlaylists,
    }
  }, [admin])

  const tracksFromParsed = (parsedList) => {
    const stamp = Date.now()
    // Mỗi bài một mốc addedAt tăng dần để khi thêm nhiều link cùng lúc, thứ tự
    // rõ ràng (bài sau mới hơn) thay vì trùng mốc rồi xếp lộn xộn.
    return parsedList.map((p, offset) => { const { key, ...rest } = trackFromParsed(p, '', stamp + offset); return rest })
  }

  // Thêm link vào một playlist đã tạo
  const addToPlaylist = useCallback((playlistId, parsedList) => {
    const pl = playlistsRef.current.find((p) => p.id === playlistId)
    if (!pl) return
    const merged = sortTracksNewest([...pl.tracks, ...tracksFromParsed(parsedList)]).map(({ track }) => track)
    if (supaRef.current.enabled) supaRef.current.updatePlaylistRow(playlistId, merged)
    else setLocalPlaylists((list) => list.map((p) => (p.id === playlistId ? { ...p, tracks: merged, ts: Date.now() } : p)))
  }, [])

  // Chuyển 1 bài từ playlist này sang playlist khác (hoặc ra Hàng chờ)
  const moveTrack = useCallback((fromId, index, toId) => {
    const from = playlistsRef.current.find((p) => p.id === fromId)
    if (!from) return
    const track = from.tracks[index]
    if (!track || fromId === toId) return
    const remaining = from.tracks.filter((_, i) => i !== index)
    if (toId === '__queue__') {
      setQueue((q) => [...q, { key: nextKey(), ...track }])
      if (supaRef.current.enabled) supaRef.current.updatePlaylistRow(fromId, remaining)
      else setLocalPlaylists((list) => list.map((p) => (p.id === fromId ? { ...p, tracks: remaining } : p)))
      return
    }
    const to = playlistsRef.current.find((p) => p.id === toId)
    if (!to) return
    const movedTrack = { ...track, addedAt: Date.now() }
    const toTracks = sortTracksNewest([...to.tracks, movedTrack]).map(({ track: item }) => item)
    if (supaRef.current.enabled) {
      supaRef.current.movePlaylistTrack(fromId, index, toId)
    } else {
      setLocalPlaylists((list) => list.map((p) => (
        p.id === fromId ? { ...p, tracks: remaining, ts: Date.now() } : p.id === toId ? { ...p, tracks: toTracks, ts: Date.now() } : p
      )))
    }
  }, [])

  // Xoá 1 bài khỏi playlist
  const removeFromPlaylist = useCallback((playlistId, index) => {
    const pl = playlistsRef.current.find((p) => p.id === playlistId)
    if (!pl) return
    const tracks = pl.tracks.filter((_, i) => i !== index)
    if (supaRef.current.enabled) supaRef.current.updatePlaylistRow(playlistId, tracks)
    else setLocalPlaylists((list) => list.map((p) => (p.id === playlistId ? { ...p, tracks, ts: Date.now() } : p)))
  }, [])

  // Tạo playlist mới từ link
  const createPlaylistWith = useCallback((name, parsedList) => {
    const tracks = sortTracksNewest(tracksFromParsed(parsedList)).map(({ track }) => track)
    const nm = name || `Playlist ${new Date().toLocaleDateString('vi-VN')}`
    if (supaRef.current.enabled) supaRef.current.savePlaylistRow(nm, tracks)
    else setLocalPlaylists((list) => [{ id: `pl${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name: nm, tracks, ts: Date.now() }, ...list])
  }, [])
  const onRemove = useCallback((i) => {
    setQueue((q) => q.filter((_, idx) => idx !== i))
    setIndex((cur) => (i < cur ? cur - 1 : cur))
  }, [])

  const onPlaybackError = useCallback((_code, failedTrack) => {
    const failed = failedTrack || queueRef.current[indexRef.current]
    if (!failed) return
    // Lỗi mạng/YouTube thường chỉ là tạm thời. Chỉ bỏ khỏi hàng chờ hiện tại,
    // không tự ý xóa bài khỏi playlist đã lưu của người dùng.
    setQueue((q) => {
      let failedIndex = q.findIndex((t) => failed.key && t.key === failed.key)
      if (failedIndex < 0) failedIndex = Math.max(0, Math.min(indexRef.current, q.length - 1))
      const nextQueue = q.filter((_, i) => i !== failedIndex)
      if (!nextQueue.length) {
        setIndex(0)
        setTimeout(() => yt.stop(), 0)
        return nextQueue
      }
      const nextIndex = Math.min(failedIndex, nextQueue.length - 1)
      setIndex(nextIndex)
      setTimeout(() => yt.playTrack(nextQueue[nextIndex]), 0)
      return nextQueue
    })
  }, [yt])

  const onNext = useCallback(() => {
    const currentQueue = queueRef.current
    const nextIndex = adjacentQueueIndex(currentQueue, indexRef.current, 'next', queueSort, queueRandomSeed)
    if (nextIndex < 0 || !currentQueue[nextIndex]) return
    indexRef.current = nextIndex
    setIndex(nextIndex)
    yt.playTrack(currentQueue[nextIndex])
  }, [yt, queueSort, queueRandomSeed])
  const changeQueueSort = useCallback((mode) => {
    const nextMode = ['latest', 'name', 'random'].includes(mode) ? mode : 'latest'
    setQueueSort(nextMode)
    if (nextMode === 'random') {
      setQueueRandomSeed((seed) => (Number(seed) || Date.now()) + 1)
    }
  }, [])
  const reshuffleQueue = useCallback(() => {
    setQueueSort('random')
    setQueueRandomSeed((seed) => (Number(seed) || Date.now()) + 1)
  }, [])
  const onPrev = useCallback(() => {
    const currentQueue = queueRef.current
    const previousIndex = adjacentQueueIndex(currentQueue, indexRef.current, 'previous', queueSort, queueRandomSeed)
    if (previousIndex < 0 || !currentQueue[previousIndex]) return
    indexRef.current = previousIndex
    setIndex(previousIndex)
    yt.playTrack(currentQueue[previousIndex])
  }, [yt, queueSort, queueRandomSeed])
  const currentQueueTrack = queue[index]
  const activePlaylistName = useMemo(
    () => playlistNameForTrack(currentQueueTrack, playlists),
    [currentQueueTrack, playlists],
  )

  const onEnded = useCallback(() => {
    if (repeatMode === 'one' && currentQueueTrack) {
      yt.playTrack(currentQueueTrack)
      return
    }
    if (repeatMode === 'all') {
      onNext()
      return
    }
    // Tắt lặp: phát tiếp bài kế theo thứ tự đang hiển thị, hết danh sách mới dừng.
    if (!isLastInQueueOrder(queueRef.current, indexRef.current, queueSort, queueRandomSeed)) {
      onNext()
      return
    }
    yt.stop()
  }, [currentQueueTrack, onNext, repeatMode, yt, queueSort, queueRandomSeed])
  useEffect(() => { yt.setOnEnded(onEnded) }, [yt, onEnded])

  // Chuỗi phát cho YouTube: nạp sẵn các bài sắp nghe để YouTube tự chuyển bài và
  // nút "bài sau" trên màn hình khóa chỉ cần nhảy trong chuỗi (iPhone chặn nạp
  // video mới khi khóa màn). Đọc qua ref để luôn dùng thứ tự/chế độ lặp mới nhất.
  const playbackOrderRef = useRef({ sort: queueSort, seed: queueRandomSeed, repeatMode })
  playbackOrderRef.current = { sort: queueSort, seed: queueRandomSeed, repeatMode }
  useEffect(() => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
    yt.setSequenceBuilder((track) => buildPlaybackSequence(queueRef.current, track, playbackOrderRef.current))
    yt.setOnAdvance((track) => {
      const q = queueRef.current
      let i = track?.key ? q.findIndex((item) => item.key === track.key) : -1
      if (i < 0 && track?.videoId) i = q.findIndex((item) => item.kind === 'video' && item.videoId === track.videoId)
      if (i >= 0) { indexRef.current = i; setIndex(i) }
    })
  }, [yt.setSequenceBuilder, yt.setOnAdvance])
  // Chỉ dựng lại chuỗi khi người dùng đổi chế độ lặp / cách sắp xếp (hàm ổn định,
  // không chạy lại theo mỗi lần trạng thái trình phát thay đổi).
  const refreshSequence = yt.refreshSequence
  useEffect(() => { refreshSequence() }, [refreshSequence, repeatMode, queueSort, queueRandomSeed])
  useEffect(() => { yt.setOnError(onPlaybackError) }, [yt, onPlaybackError])
  useEffect(() => { if (yt.ready) yt.setVolume(ytVolume) }, [ytVolume, yt.ready, yt])

  // Khi mở trang, ưu tiên bài nhạc mặc định do admin đã chọn. Nếu chưa có hàng
  // chờ chung thì mới chọn ngẫu nhiên từ playlist. Trình duyệt có thể chặn âm
  // thanh tự phát -> lần chạm đầu tiên sẽ tiếp tục bài đã chuẩn bị.
  const ytLiveRef = useRef(yt); ytLiveRef.current = yt
  const mediaControlsRef = useRef({ onNext, onPrev })
  mediaControlsRef.current = { onNext, onPrev }
  const autoStartedRef = useRef(false)
  const pendingAutoRef = useRef(false)
  useEffect(() => {
    if (autoStartedRef.current || !yt.ready || (roomSettings.enabled && !roomHydrated)) return
    let cancelled = false
    const prepareMusic = () => {
      if (autoStartedRef.current || cancelled) return
      if (defaultTrack) {
        setRecentPlayback(true)
        const existingIndex = queue.findIndex((track) => sameTrack(track, defaultTrack))
        const selectedTrack = existingIndex >= 0 ? queue[existingIndex] : { key: nextKey(), ...defaultTrack }
        const selectedIndex = existingIndex >= 0 ? existingIndex : 0
        if (existingIndex < 0) setQueue((q) => [selectedTrack, ...q])
        autoStartedRef.current = true
        setIndex(selectedIndex)
        pendingAutoRef.current = autoplay
        setTimeout(() => {
          if (autoplay) ytLiveRef.current.playTrack(selectedTrack)
          else ytLiveRef.current.cueTrack(selectedTrack)
        }, 0)
        return
      }
      if (queue.length) {
        const newest = queue
          .map((track, queueIndex) => ({ track, queueIndex }))
          .sort((a, b) => trackAddedTime(b.track, b.queueIndex) - trackAddedTime(a.track, a.queueIndex))
          .slice(0, recentLimit)
        const selectedIndex = newest[0]?.queueIndex ?? Math.max(0, Math.min(index, queue.length - 1))
        const track = queue[selectedIndex]
        setRecentPlayback(true)
        autoStartedRef.current = true
        setIndex(selectedIndex)
        pendingAutoRef.current = autoplay
        setTimeout(() => {
          if (autoplay) ytLiveRef.current.playTrack(track)
          else ytLiveRef.current.cueTrack(track)
        }, 0)
        return
      }

      // Chưa có hàng chờ chung -> chọn ngẫu nhiên playlist và một bài trong đó.
      const pls = (playlistsRef.current || []).filter((pl) => pl.tracks && pl.tracks.length)
      if (!pls.length) return
      autoStartedRef.current = true
      const pl = pls[Math.floor(Math.random() * pls.length)]
      const tracks = sortTracksNewest(pl.tracks).map(({ track, originalIndex }) => ({
        key: nextKey(), ...track, sourcePlaylistId: pl.id, sourcePlaylistName: pl.name, sourceTrackIndex: originalIndex,
      }))
      const i = Math.floor(Math.random() * tracks.length)
      setQueue(tracks)
      setIndex(i)
      pendingAutoRef.current = autoplay
      setTimeout(() => {
        if (autoplay) ytLiveRef.current.playTrack(tracks[i])
        else ytLiveRef.current.cueTrack(tracks[i])
      }, 0)
    }
    if (queue.length || (playlists || []).some((pl) => pl.tracks && pl.tracks.length)) prepareMusic()
    else { const timer = setTimeout(prepareMusic, 1500); return () => { cancelled = true; clearTimeout(timer) } }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yt.ready, autoplay, defaultTrack, playlists, queue, index, recentLimit, roomHydrated, roomSettings.enabled])
  useEffect(() => {
    const kick = () => {
      const y = ytLiveRef.current
      if (pendingAutoRef.current && !y.playing) y.play()
      pendingAutoRef.current = false
    }
    window.addEventListener('pointerdown', kick, { once: true })
    return () => window.removeEventListener('pointerdown', kick)
  }, [])

  useEffect(() => {
    if (!yt.nowTitle) return
    const track = queueRef.current[index]
    if (!track) return
    if (track.kind === 'video' && track.videoId) rememberTitle(track.videoId, yt.nowTitle) // lưu tên để dùng lại mọi nơi
    setQueue((q) => {
      if (!q[index] || q[index].title === yt.nowTitle) return q
      const nq = [...q]; nq[index] = { ...nq[index], title: yt.nowTitle }; return nq
    })
    // Sau lần phát đầu tiên, ghi lại đúng tiêu đề YouTube vào playlist đã lưu.
    if (track.kind !== 'video' || !track.sourcePlaylistId) return
    const pl = playlistsRef.current.find((p) => p.id === track.sourcePlaylistId)
    if (!pl) return
    let sourceIndex = Number.isInteger(track.sourceTrackIndex) ? track.sourceTrackIndex : -1
    if (pl.tracks[sourceIndex]?.videoId !== track.videoId) {
      sourceIndex = pl.tracks.findIndex((t) => t.kind === 'video' && t.videoId === track.videoId)
    }
    if (sourceIndex < 0 || pl.tracks[sourceIndex].title === yt.nowTitle) return
    const tracks = pl.tracks.map((t, i) => (i === sourceIndex ? { ...t, title: yt.nowTitle } : t))
    if (supaRef.current.enabled) supaRef.current.updatePlaylistRow(pl.id, tracks)
    else setLocalPlaylists((list) => list.map((p) => (p.id === pl.id ? { ...p, tracks } : p)))
  }, [yt.nowTitle, index])

  // Điều khiển nhạc trên màn hình khóa / trung tâm thông báo (MediaSession)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const track = currentQueueTrack
    try {
      const mediaTitle = yt.nowTitle || track?.title
      if (mediaTitle && typeof window.MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: mediaTitle,
          artist: 'Dưới Tán Thông',
          album: activePlaylistName || 'Mới đăng',
          artwork: track?.videoId
            ? [{ src: `https://i.ytimg.com/vi/${track.videoId}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' }]
            : [],
        })
      }
      navigator.mediaSession.playbackState = yt.playing ? 'playing' : 'paused'
    } catch { /* ignore */ }
  }, [currentQueueTrack, activePlaylistName, yt.nowTitle, yt.playing, yt])
  // Thanh tiến trình trên màn hình khóa (kéo để tua tới đoạn muốn nghe): báo độ
  // dài + vị trí ngay khi biết được, và báo lại khi đổi bài, phát/dừng hoặc vừa tua.
  const { subscribeProgress: subscribeYtProgress, getProgress: getYtProgress } = yt
  const ytPlayingNow = yt.playing
  const ytTrackId = yt.current?.key || yt.current?.videoId || ''
  const lastPositionRef = useRef(null)
  useEffect(() => {
    const session = typeof navigator !== 'undefined' ? navigator.mediaSession : null
    if (!session || typeof session.setPositionState !== 'function') return undefined
    const report = () => {
      const { currentTime, duration } = getYtProgress()
      const next = nextPositionState(lastPositionRef.current, { trackId: ytTrackId, currentTime, duration, playing: ytPlayingNow })
      if (!next) return
      try {
        session.setPositionState({ duration: next.duration, playbackRate: 1, position: next.position })
        lastPositionRef.current = next
      } catch { /* ignore */ }
    }
    report()
    return subscribeYtProgress(report)
  }, [subscribeYtProgress, getYtProgress, ytPlayingNow, ytTrackId])
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    const register = () => {
      registerLockScreenActions(navigator.mediaSession, {
        play: () => ytLiveRef.current.play(),
        pause: () => ytLiveRef.current.pause(),
        previoustrack: () => mediaControlsRef.current.onPrev(),
        nexttrack: () => mediaControlsRef.current.onNext(),
        // Kéo thanh tiến trình trên màn hình khóa -> tua tới đúng giây đó.
        seekto: (details) => {
          const target = Number(details?.seekTime)
          if (!Number.isFinite(target)) return
          const { duration } = ytLiveRef.current.getProgress()
          ytLiveRef.current.seekTo(duration > 0 ? Math.min(Math.max(0, target), duration) : Math.max(0, target))
        },
      })
    }
    register()
    // Một số trình duyệt/iframe (đặc biệt Android khi khóa màn hình) có thể
    // ghi đè action sau visibilitychange. Giữ đăng ký next/previous qua một
    // khoảng ngắn sau khi chuyển nền để nút vẫn gọi đúng callback của app.
    let hiddenInterval = null
    let delayedTimers = []
    const registerAfterVisibility = () => {
      register()
      delayedTimers.forEach((timer) => clearTimeout(timer))
      delayedTimers = [100, 500, 1200].map((delay) => setTimeout(register, delay))
      if (document.visibilityState === 'hidden') {
        if (hiddenInterval) clearInterval(hiddenInterval)
        hiddenInterval = setInterval(register, 2000)
      } else if (hiddenInterval) {
        clearInterval(hiddenInterval)
        hiddenInterval = null
      }
    }
    document.addEventListener('visibilitychange', registerAfterVisibility)
    window.addEventListener('pageshow', registerAfterVisibility)
    window.addEventListener('pagehide', registerAfterVisibility)
    return () => {
      document.removeEventListener('visibilitychange', registerAfterVisibility)
      window.removeEventListener('pageshow', registerAfterVisibility)
      window.removeEventListener('pagehide', registerAfterVisibility)
      delayedTimers.forEach((timer) => clearTimeout(timer))
      if (hiddenInterval) clearInterval(hiddenInterval)
      clearLockScreenActions(navigator.mediaSession)
    }  }, [yt.current, yt.playing, yt.nowTitle])

  // ---- Mặc định chung của phòng: admin lưu, mọi người nhận khi vào + realtime ----
  const sharedSettingsRef = useRef({ visualSig: '', musicSig: '' })

  // Chờ truy vấn đầu tiên xong rồi mới cho admin phát thay đổi. Việc này tránh
  // localStorage cũ ghi đè bản mặc định chung trong lúc Supabase còn đang tải.
  useEffect(() => {
    if (!roomSettings.enabled) { setRoomHydrated(true); return }
    if (!roomSettings.ready) { setRoomHydrated(false); return }
    const s = roomSettings.settings
    if (!s) { setRoomHydrated(true); return }
    if (s.updated_by === roomSettings.clientId) { setRoomHydrated(true); return }

    const nextScene = s.scene || scene
    const nextBgId = s.bg_id || bgId
    const nextTheme = s.theme || theme
    const nextFx = s.fx_modes == null ? fx : normalizeFx(s.fx_modes)
    const nextFxSpeed = boundedSetting(s.fx_speed, fxSpeed)
    const nextFxDensity = boundedSetting(s.fx_density, fxDensity)
    const nextFxSize = boundedSetting(s.fx_size, fxSize)
    const nextFxPreset = s.fx_preset || fxPreset
    const nextFxWindDir = s.fx_wind_dir || fxWindDir
    const nextFxSwirl = boundedSetting(s.fx_swirl, fxSwirl)
    const nextVolume = 100
    const nextAutoplay = typeof s.autoplay === 'boolean' ? s.autoplay : autoplay
    const nextDefaultTrack = Object.prototype.hasOwnProperty.call(s, 'default_track') ? portableTrack(s.default_track) : defaultTrack
    const storedQueue = Array.isArray(s.queue)
      ? normalizeQueueMetadata(s.queue.map(({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }) => ({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt })), s.updated_at)
      : normalizeQueueMetadata(queue.map(({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }) => ({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt })))
    const nextIndex = storedQueue.length
      ? Math.max(0, Math.min(Number.isInteger(s.q_index) ? s.q_index : 0, storedQueue.length - 1))
      : 0

    const visualPayload = {
      scene: nextScene, bg_id: nextBgId, theme: nextTheme, fx_modes: nextFx,
      fx_speed: nextFxSpeed, fx_density: nextFxDensity, fx_size: nextFxSize,
      fx_preset: nextFxPreset, fx_wind_dir: nextFxWindDir, fx_swirl: nextFxSwirl,
    }
    const musicPayload = { queue: storedQueue, q_index: nextIndex, yt_volume: nextVolume, autoplay: nextAutoplay, default_track: nextDefaultTrack }
    sharedSettingsRef.current.visualSig = `${supaConfig.room}|${JSON.stringify(visualPayload)}`
    sharedSettingsRef.current.musicSig = `${supaConfig.room}|${JSON.stringify(musicPayload)}`

    if (nextScene !== scene) setScene(nextScene)
    if (nextBgId !== bgId) setBgId(nextBgId)
    setHiddenBg((hidden) => (hidden.includes(nextBgId) ? hidden.filter((id) => id !== nextBgId) : hidden))
    if (nextTheme !== theme) setTheme(nextTheme)
    if (JSON.stringify(nextFx) !== JSON.stringify(fx)) setFx(nextFx)
    if (nextFxSpeed !== fxSpeed) setFxSpeed(nextFxSpeed)
    if (nextFxDensity !== fxDensity) setFxDensity(nextFxDensity)
    if (nextFxSize !== fxSize) setFxSize(nextFxSize)
    if (nextFxPreset !== fxPreset) setFxPreset(nextFxPreset)
    if (nextFxWindDir !== fxWindDir) setFxWindDir(nextFxWindDir)
    if (nextFxSwirl !== fxSwirl) setFxSwirl(nextFxSwirl)
    if (nextVolume !== ytVolume) setYtVolume(nextVolume)
    if (nextAutoplay !== autoplay) setAutoplay(nextAutoplay)
    if (JSON.stringify(nextDefaultTrack) !== JSON.stringify(defaultTrack)) setDefaultTrack(nextDefaultTrack)
    if (queueSignature(storedQueue) !== queueSignature(queue)) {
      setQueue(storedQueue.map((track) => ({ key: nextKey(), ...track })))
    }
    if (nextIndex !== index) setIndex(nextIndex)
    setRoomHydrated(true)
    // Chỉ chạy khi có snapshot phòng mới; các giá trị hiện tại là fallback tương thích dữ liệu cũ.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomSettings.enabled, roomSettings.ready, roomSettings.settings, roomSettings.clientId])

  const sharedVisualPayload = {
    scene, bg_id: bgId, theme, fx_modes: fx,
    fx_speed: fxSpeed, fx_density: fxDensity, fx_size: fxSize,
    fx_preset: fxPreset, fx_wind_dir: fxWindDir, fx_swirl: fxSwirl,
  }
  const sharedVisualSig = `${supaConfig.room}|${JSON.stringify(sharedVisualPayload)}`
  useEffect(() => {
    if (!admin || !roomSettings.enabled || !roomSettings.ready || !roomHydrated) return
    if (sharedVisualSig === sharedSettingsRef.current.visualSig) return
    const timer = setTimeout(() => {
      sharedSettingsRef.current.visualSig = sharedVisualSig
      roomSettings.save(sharedVisualPayload)
    }, 250)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedVisualSig, admin, roomSettings.enabled, roomSettings.ready, roomHydrated])

  const sharedQueue = queue.map(({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }) => ({ kind, videoId, playlistId, title, sourcePlaylistId, sourcePlaylistName, sourceTrackIndex, recordId, addedAt }))
  const sharedMusicPayload = {
    queue: sharedQueue,
    q_index: sharedQueue.length ? Math.max(0, Math.min(index, sharedQueue.length - 1)) : 0,
    yt_volume: ytVolume,
    autoplay,
    default_track: portableTrack(defaultTrack),
  }
  const sharedMusicSig = `${supaConfig.room}|${JSON.stringify(sharedMusicPayload)}`
  useEffect(() => {
    if (!admin || !recentPlayback || !roomSettings.enabled || !roomSettings.ready || !roomHydrated) return
    if (sharedMusicSig === sharedSettingsRef.current.musicSig) return
    const timer = setTimeout(() => {
      sharedSettingsRef.current.musicSig = sharedMusicSig
      roomSettings.save(sharedMusicPayload)
    }, 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedMusicSig, admin, recentPlayback, roomSettings.enabled, roomSettings.ready, roomHydrated])

  const toggleLeft = (tab) => {
    if (tab === 'music') setMusicActivated(true)
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 700px)').matches) setRightTab(null)
    setLeftTab((cur) => (cur === tab ? null : tab))
  }
  const queueOrder = useMemo(
    () => queueIndexesBySort(queue, queueSort, queueRandomSeed),
    [queue, queueSort, queueRandomSeed],
  )

  const addUserBg = useCallback((label, url) => {
    const id = `u${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    setUserBgs((list) => [...list, { id, label: label || 'Ảnh của tôi', url, thumb: url }])
    setBgId(id)
  }, [])

  const removeBackground = useCallback((id) => {
    setUserBgs((list) => {
      if (list.some((b) => b.id === id)) return list.filter((b) => b.id !== id) // ảnh tự thêm -> xóa hẳn
      setHiddenBg((h) => (h.includes(id) ? h : [...h, id])) // ảnh mặc định -> ẩn đi
      return list
    })
    setBgId((cur) => (cur === id ? '' : cur))
  }, [])

  // Thêm/xóa ảnh hợp nhất: Supabase khi bật chung, không thì local.
  const addImage = useCallback(async ({ label, file, url }) => {
    if (sharedRef.current) return galleryRef.current.addImage({ label, file, url })
    if (file) {
      const reader = new FileReader()
      reader.onload = () => addUserBg(label || file.name.replace(/\.[^.]+$/, ''), reader.result)
      reader.readAsDataURL(file)
    } else if (url) {
      addUserBg(label || 'Ảnh của tôi', url)
    }
  }, [addUserBg])

  const removeImage = useCallback((id) => {
    if (BUILTIN_SCENES.some((s) => s.id === id)) { // chủ đề dựng sẵn -> ẩn cục bộ (có thể khôi phục)
      setHiddenBg((h) => (h.includes(id) ? h : [...h, id]))
      setBgId((cur) => (cur === id ? '' : cur))
      return
    }
    if (sharedRef.current) { galleryRef.current.removeImage(id); setBgId((cur) => (cur === id ? '' : cur)) }
    else removeBackground(id)
  }, [removeBackground])

  const renameImage = useCallback(async (id, label) => {
    const nextLabel = label?.trim()
    if (!nextLabel) return false
    if (BUILTIN_SCENES.some((s) => s.id === id)) {
      setBgLabels((labels) => ({ ...labels, [id]: nextLabel }))
      return true
    }
    if (sharedRef.current) return galleryRef.current.renameImage(id, nextLabel)
    if (DEFAULT_BACKGROUNDS.some((b) => b.id === id)) {
      setBgLabels((labels) => ({ ...labels, [id]: nextLabel }))
      return true
    }
    setUserBgs((list) => list.map((b) => (b.id === id ? { ...b, label: nextLabel } : b)))
    return true
  }, [])

  // Máy có WebGL -> dùng LeafEngine (3D); không thì rơi về hiệu ứng CSS.
  const webglOK = useMemo(() => hasWebGL(), [])
  const [fxEngineReady, setFxEngineReady] = useState(false)
  useEffect(() => {
    if (!webglOK || !activeFx.length || fxEngineReady) return undefined
    const ready = () => setFxEngineReady(true)
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(ready, { timeout: 1800 })
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(ready, 900)
    return () => window.clearTimeout(id)
  }, [webglOK, activeFx.length, fxEngineReady])
  return (
    <div className={`app ${uiHidden ? 'is-immersive' : ''} ${leftTab ? 'is-left-open' : ''} ${rightTab ? 'is-right-open' : ''} ${musicView === 'now' ? 'is-music-now' : ''}`} data-theme={theme}>
      <Scene scene={scene} photo={currentBg?.url || ''} />
      {webglOK && activeFx.length > 0 && fxEngineReady ? (
        <Suspense fallback={<FallingFx modes={activeFx} speed={fxSpeed} density={fxDensity} size={fxSize} />}>
          <LeafEngine modes={activeFx} speed={fxSpeed} density={fxDensity} sizeLevel={fxSize} preset={fxPreset} windDir={fxWindDir} swirl={fxSwirl} paused={Boolean(leftTab || rightTab)} />
        </Suspense>
      ) : (
        <FallingFx modes={activeFx} speed={fxSpeed} density={fxDensity} size={fxSize} />
      )}


      <div className="stage">
        <header className="topbar">
          <div className="brand">
            <h1 className="brand__title">
              <img className="brand__lockup" src="/brand-pine-wordmark-header-900.webp"
                srcSet="/brand-pine-wordmark-header-900.webp 900w, /brand-pine-wordmark-header.webp 2172w"
                sizes="(max-width: 480px) 210px, 252px" alt="Dưới Tán Thông" width="900" height="300" />
            </h1>
            <div className="brand__name">
              <p className="brand__tagline">{tagline}</p>
              {featuredPoem && (
                <article className="brand__poem" title="Một đoạn ngẫu nhiên từ Góc Hoài Niệm">
                  {featuredPoem.title && <div className="brand__poem-head"><strong>{featuredPoem.title}</strong></div>}
                  <div className="brand__poem-body">{featuredPoem.body}</div>
                </article>
              )}
            </div>
          </div>
        </header>

        {/* Drawer trái: Nhạc (trượt từ cạnh trái) */}
        <aside className={`drawer drawer--left ${leftTab ? 'is-open' : ''}`} aria-hidden={!leftTab} inert={!leftTab ? '' : undefined}>
          <div className="drawer__tabs">
            <strong className="drawer__title">Nhạc</strong>
            <button className="drawer__close" onClick={() => setLeftTab(null)} title="Đóng" aria-label="Đóng Nhạc"><IconClose /></button>
          </div>
          <div className="drawer__body">
            <Player
                queue={queue} index={index} yt={yt} playlistName={activePlaylistName} titles={titles}
                onNext={onNext} onPrev={onPrev} ytVolume={ytVolume} setYtVolume={setYtVolume}
                onAddMany={onAddMany} onSelect={playAt} onSelectRecent={playRecentAt} onPlayRecent={playFromLibrary} onRemove={onRemove} onClear={onClear}
                showVideo={showVideo} onToggleVideo={() => setShowVideo((v) => !v)}
                queueOrder={queueOrder} queueSort={queueSort}
                onQueueSortChange={changeQueueSort} onReshuffleQueue={reshuffleQueue}
                playlists={playlists} onSavePlaylist={savePlaylist}
                onLoadPlaylist={loadPlaylist} onDeletePlaylist={deletePlaylist}
                onAddToPlaylist={addToPlaylist} onCreatePlaylist={createPlaylistWith}
                onMoveTrack={moveTrack} onRemoveFromPlaylist={removeFromPlaylist} onRenamePlaylist={renamePlaylist}
                admin={admin} defaultTrack={defaultTrack}
                onSetDefaultTrack={setOpeningTrack} onClearDefaultTrack={clearOpeningTrack}
                recentLimit={recentLimit} onRecentLimitChange={setRecentLimit}
                onTabChange={setMusicView} active={musicActivated}
                repeatMode={repeatMode} onRepeatModeChange={setRepeatMode}
              />
          </div>
        </aside>

        {/* Drawer phải: Nhật ký / Hoài niệm (trượt từ cạnh phải) */}
        <aside className={`drawer drawer--right ${rightTab && ((rightTab === 'poems' && privatePoemAccess) || (rightTab === 'journal' && journalAccess)) ? 'is-open' : ''} ${rightTab === 'poems' ? 'drawer--poems' : 'drawer--journal'}`} aria-hidden={!rightTab || (rightTab === 'poems' ? !privatePoemAccess : !journalAccess)} inert={!rightTab || (rightTab === 'poems' ? !privatePoemAccess : !journalAccess) ? '' : undefined}>
          <div className="drawer__body drawer__body--flush">
            {privatePoemAccess && rightTab === 'poems' ? (
              <Poems
                poems={poemsApi.poems} error={poemsApi.error} username={username} admin={admin}
                canContribute={journalAccess}
                page={poemsApi.page} pageCount={poemsApi.pageCount} loadingPage={poemsApi.loadingPage} onGoToPage={poemsApi.goToPage}
                onAddPoem={poemsApi.addPoem} onEditPoem={poemsApi.editPoem} onDeletePoem={poemsApi.deletePoem}
                onAddComment={poemsApi.addComment} onDeleteComment={poemsApi.deleteComment}
                onToggleReaction={poemsApi.toggleReaction}
                onClose={() => setRightTab(null)}
              />
            ) : journalAccess && rightTab === 'journal' ? (
              <Journal
                journal={journal} username={username} setUsername={setUsername}
                onClose={() => setRightTab(null)}
                onOpenBirthday={birthdayEligible ? () => setBirthdayOpen(true) : undefined}
                admin={admin}
              />
            ) : null}
          </div>
        </aside>
      </div>

      <Dock
        yt={yt} queue={queue} index={index} titles={titles}
        syncStatus={supa.status} syncError={supa.error || poemsApi.error}
        playlistName={activePlaylistName}
        onNext={onNext} onPrev={onPrev} ytVolume={ytVolume} setYtVolume={setYtVolume}
        queuePosition={queueOrder.indexOf(index)}
        unread={unread} unreadPoems={unreadPoems + unreadHearts}
        repeatMode={repeatMode} onRepeatModeChange={setRepeatMode}
        leftTab={leftTab} onToggleLeft={toggleLeft}
        journalAuthenticated={journalAccess} privateAuthenticated={privatePoemAccess}
        journalOpen={journalOpen} onToggleJournal={() => toggleRight('journal')}
        poemsOpen={rightTab === 'poems'} onTogglePoems={() => toggleRight('poems')}
        onLoginJournal={() => setJournalLoginOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onHideUI={() => setUiHidden(true)}
      />

      <JournalLoginModal
        open={journalLoginOpen && (!journalAccess || journalLoginTarget === 'poems')}
        unlock={journal.unlock}
        accessStatus={journal.accessStatus}
        onSuccess={completeJournalLogin}
        onClose={closeJournalLogin}
      />

      {/* Chế độ ngắm cảnh: chỉ còn vài toggle cần thiết */}
      {uiHidden && (
        <div className="immersive-bar">
          <button className="ctrl" onClick={onPrev} title="Bài trước" disabled={!queue.length} aria-label="Bài trước"><IconPrev /></button>
          <button className="ctrl ctrl--main" onClick={yt.toggle} title="Phát / Dừng" disabled={!yt.current}
            aria-label={yt.playing ? 'Dừng' : 'Phát'}>
            {yt.playing ? <IconPause /> : <IconPlay />}
          </button>
          <button className="ctrl" onClick={onNext} title="Bài sau" disabled={!queue.length} aria-label="Bài sau"><IconNext /></button>
          <button className="ctrl" onClick={() => setUiHidden(false)} title="Hiện giao diện" aria-label="Hiện giao diện"><IconImmersive /></button>
        </div>
      )}

      <SettingsModal
        open={settingsOpen} onClose={() => setSettingsOpen(false)}
        admin={admin} setAdmin={setLocalAdmin} adminManaged={supa.enabled}
        theme={theme} setTheme={setTheme} themes={THEMES}
        keepAwake={keepAwake} setKeepAwake={setKeepAwake}
        autoplay={autoplay} setAutoplay={setAutoplay}
        fx={activeFx} setFx={setFxFromSettings} fxSpeed={fxSpeed} setFxSpeed={setFxSpeed}
        fxDensity={fxDensity} setFxDensity={setFxDensity}
        fxSize={fxSize} setFxSize={setFxSize}
        fxPreset={fxPreset} setFxPreset={setFxPreset}
        fxWindDir={fxWindDir} setFxWindDir={setFxWindDir} fxSwirl={fxSwirl} setFxSwirl={setFxSwirl}
        backgrounds={backgrounds} bgId={bgId} setBgId={setBgId}
        onAddImage={addImage} onRemoveImage={removeImage} onRenameImage={renameImage}
        shared={useShared} galleryError={gallery.error}
        onSyncPlaylistTitles={syncPlaylistTitles}
        hiddenCount={hiddenBg.length} onRestoreBg={() => setHiddenBg([])}
        playlists={playlists} onImportPlaylists={importPlaylists}
      />
      {journalAccess && birthdayOpen && birthdayEligible && (
        <BirthdayWelcome onClose={() => setBirthdayOpen(false)} />
      )}
    </div>
  )
}
