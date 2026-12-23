import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useYouTube, useYouTubeProgress } from '../src/hooks/useYouTube'
import { fetchVideoTitle, parseYouTube, videoThumb } from '../src/lib/youtube'
import { load, save } from '../src/lib/storage'
import { SUPABASE_DEFAULTS } from '../src/lib/supabaseDefaults'
import { adjacentQueueIndex, isLastInQueueOrder, queueIndexesBySort } from '../src/lib/playlistSort'
import { buildPlaybackSequence } from '../src/lib/playbackSequence'
import { clearLockScreenActions, registerLockScreenActions } from '../src/lib/mediaSession'
import { IconNext, IconPause, IconPlay, IconPrev, IconRepeat, IconRepeatOne } from '../src/components/icons'
import { usePlaylistsRoom } from './usePlaylistsRoom'
import { debugLog, startPlaybackDebug } from './playbackDebug'
import backgroundUrl from '../public/scenes/morning.jpg'

// "Dưới Tán Thông · Nghe nhạc": chỉ nghe nhạc + quản lý playlist (dùng chung
// playlist với app chính). Không hiệu ứng, không chat, không thơ, một ảnh nền.
// Trình phát nạp sẵn danh sách bài cho YouTube để khi tắt màn hình vẫn tự sang
// bài và nút "bài sau" trên màn hình khóa chạy được (iPhone).

const SORTS = [
  { id: 'latest', label: 'Mới thêm' },
  { id: 'name', label: 'Tên A–Z' },
  { id: 'random', label: 'Ngẫu nhiên' },
]
const REPEAT_LABEL = { off: 'Phát hết rồi dừng', all: 'Lặp cả danh sách', one: 'Lặp bài này' }
const NEXT_REPEAT = { off: 'all', all: 'one', one: 'off' }

const uid = () => globalThis.crypto?.randomUUID?.() || `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
const sameTrack = (a, b) => Boolean(a && b && (a.kind === 'playlist' ? a.playlistId === b.playlistId : a.videoId === b.videoId))
const formatTime = (value) => {
  const total = Math.max(0, Math.floor(Number(value) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)

// Bài trong playlist -> mục hàng chờ (key ổn định theo playlist + recordId).
function queueFromPlaylist(playlist) {
  return (playlist?.tracks || [])
    .filter((track) => track && (track.videoId || track.playlistId))
    .map((track, i) => ({
      ...track,
      kind: track.kind || (track.videoId ? 'video' : 'playlist'),
      key: `${playlist.id}:${track.recordId || track.videoId || track.playlistId || i}`,
      sourcePlaylistId: playlist.id,
    }))
}

function findQueueIndex(queue, track) {
  if (!track) return -1
  let i = track.key ? queue.findIndex((item) => item.key === track.key) : -1
  if (i < 0) i = queue.findIndex((item) => sameTrack(item, track))
  return i
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(''), ms))])
}

export default function MusicApp() {
  const yt = useYouTube('yt-frame', true)
  useEffect(() => { startPlaybackDebug() }, [])
  const progress = useYouTubeProgress(yt)
  const room = usePlaylistsRoom(SUPABASE_DEFAULTS)

  const [queue, setQueue] = useState(() => { const q = load('music.queue', []); return Array.isArray(q) ? q : [] })
  const [sourceId, setSourceId] = useState(() => load('music.source', null))
  const [sort, setSort] = useState(() => oneOf(load('music.sort', 'latest'), ['latest', 'name', 'random'], 'latest'))
  const [seed, setSeed] = useState(() => Number(load('music.seed', 1)) || 1)
  // Bài đang dở từ lần trước; chưa từng phát thì bắt đầu từ bài ĐẦU theo thứ tự hiển thị.
  const [index, setIndex] = useState(() => {
    const saved = load('music.index', null)
    if (Number.isInteger(saved) && saved >= 0 && saved < queue.length) return saved
    return queueIndexesBySort(queue, sort, seed)[0] ?? 0
  })
  const [repeat, setRepeat] = useState(() => oneOf(load('music.repeat', 'all'), ['off', 'all', 'one'], 'all'))
  const [titles, setTitles] = useState(() => { const t = load('music.titles', {}); return t && typeof t === 'object' ? t : {} })
  const [tab, setTab] = useState('now')
  const [note, setNote] = useState('')

  useEffect(() => save('music.queue', queue), [queue])
  useEffect(() => save('music.index', index), [index])
  useEffect(() => save('music.source', sourceId), [sourceId])
  useEffect(() => save('music.sort', sort), [sort])
  useEffect(() => save('music.seed', seed), [seed])
  useEffect(() => save('music.repeat', repeat), [repeat])
  useEffect(() => save('music.titles', titles), [titles])
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 3500)
    return () => clearTimeout(timer)
  }, [note])

  const queueRef = useRef(queue); queueRef.current = queue
  const indexRef = useRef(index); indexRef.current = index
  const optionsRef = useRef({ sort, seed, repeat }); optionsRef.current = { sort, seed, repeat }
  const ytRef = useRef(yt); ytRef.current = yt

  const nameOf = useCallback((track) => {
    if (!track) return ''
    if (track.title) return track.title
    if (track.kind === 'playlist') return 'Playlist YouTube'
    return titles[track.videoId] || 'Đang tải tên bài…'
  }, [titles])

  const playAt = useCallback((i) => {
    const track = queueRef.current[i]
    if (!track) return
    indexRef.current = i
    setIndex(i)
    debugLog('play-at', { i, vid: track.videoId, list: Boolean(track.playlistId) })
    ytRef.current.playTrack(track)
  }, [])

  const step = useCallback((direction) => {
    const { sort: s, seed: sd } = optionsRef.current
    const next = adjacentQueueIndex(queueRef.current, indexRef.current, direction, s, sd)
    if (next >= 0) playAt(next)
  }, [playAt])

  // ---- Trình phát: chuỗi bài cho YouTube, hết bài, lỗi ----
  useEffect(() => {
    yt.setSequenceBuilder((track) => {
      const { sort: s, seed: sd, repeat: r } = optionsRef.current
      const built = buildPlaybackSequence(queueRef.current, track, { sort: s, seed: sd, repeatMode: r })
      // Có danh sách -> YouTube nạp cả danh sách; null -> chỉ nạp 1 bài lẻ.
      debugLog('sequence', built ? { n: built.tracks.length, loop: built.loop, repeat: r } : { n: 0, repeat: r, queue: queueRef.current.length })
      return built
    })
    yt.setOnAdvance((track) => {
      const i = findQueueIndex(queueRef.current, track)
      if (i >= 0) { indexRef.current = i; setIndex(i) }
    })
  }, [yt.setSequenceBuilder, yt.setOnAdvance]) // eslint-disable-line react-hooks/exhaustive-deps

  const refreshSequence = yt.refreshSequence
  useEffect(() => { refreshSequence() }, [refreshSequence, sort, seed, repeat])

  useEffect(() => {
    debugLog('state', { playing: yt.playing, buffering: yt.buffering, vid: yt.current?.videoId })
  }, [yt.playing, yt.buffering, yt.current])

  const errorRunRef = useRef(0)
  useEffect(() => { if (yt.playing) errorRunRef.current = 0 }, [yt.playing])
  useEffect(() => {
    yt.setOnEnded(() => {
      const q = queueRef.current
      const { sort: s, seed: sd, repeat: r } = optionsRef.current
      if (!q.length) { ytRef.current.stop(); return }
      if (r === 'one') { playAt(indexRef.current); return }
      if (r === 'all' || !isLastInQueueOrder(q, indexRef.current, s, sd)) { step('next'); return }
      ytRef.current.stop()
    })
    yt.setOnError(() => {
      errorRunRef.current += 1
      if (errorRunRef.current >= Math.max(1, queueRef.current.length)) {
        ytRef.current.stop()
        setNote('Không phát được các bài trong danh sách.')
        return
      }
      setNote('Bài này không phát được, chuyển sang bài kế.')
      step('next')
    })
  }, [yt.setOnEnded, yt.setOnError, playAt, step]) // eslint-disable-line react-hooks/exhaustive-deps

  // Bắt đầu phát giống hệt app chính: chỉ nạp nhạc khi người dùng bấm, nạp cả
  // danh sách và phát ngay (không nạp sẵn ở trạng thái chờ khi mở trang).
  const togglePlay = useCallback(() => {
    const player = ytRef.current
    debugLog('toggle', { hasCurrent: Boolean(player.current), playing: player.playing })
    if (player.current) { player.toggle(); return }
    const q = queueRef.current
    if (!q.length) { setTab('add'); return }
    const { sort: s, seed: sd } = optionsRef.current
    playAt(q[indexRef.current] ? indexRef.current : queueIndexesBySort(q, s, sd)[0])
  }, [playAt])

  // ---- Tên bài: lấy từ trình phát, hoặc tra trước qua YouTube (không cần phát) ----
  const current = queue[index]
  useEffect(() => {
    if (!yt.nowTitle || !current?.videoId || current.title || titles[current.videoId] === yt.nowTitle) return
    setTitles((prev) => ({ ...prev, [current.videoId]: yt.nowTitle }))
  }, [yt.nowTitle, current?.videoId, current?.title]) // eslint-disable-line react-hooks/exhaustive-deps

  const triedTitlesRef = useRef(new Set())
  useEffect(() => {
    const missing = []
    const consider = (track) => {
      if (track?.kind === 'video' && track.videoId && !track.title && !titles[track.videoId]
        && !triedTitlesRef.current.has(track.videoId) && !missing.includes(track.videoId)) missing.push(track.videoId)
    }
    queue.forEach(consider)
    room.playlists.forEach((pl) => pl.tracks.forEach(consider))
    if (!missing.length) return undefined
    let cancelled = false
    const batch = missing.slice(0, 20)
    batch.forEach((id) => triedTitlesRef.current.add(id))
    ;(async () => {
      const found = {}
      for (const id of batch) {
        if (cancelled) break
        const name = await withTimeout(fetchVideoTitle(id), 6000)
        if (name) found[id] = name
      }
      if (!cancelled && Object.keys(found).length) setTitles((prev) => ({ ...prev, ...found }))
    })()
    return () => { cancelled = true }
  }, [queue, room.playlists, titles])

  // ---- Hàng chờ đang phát từ một playlist: theo kịp khi playlist đổi (thêm/xóa bài) ----
  const sourcePlaylist = room.playlists.find((pl) => pl.id === sourceId) || null
  useEffect(() => {
    if (!sourcePlaylist) return
    const fresh = queueFromPlaylist(sourcePlaylist)
    const signature = (list) => list.map((t) => `${t.key}|${t.title || ''}`).join('\n')
    if (signature(fresh) === signature(queueRef.current)) return
    const playing = queueRef.current[indexRef.current]
    let nextIndex = playing ? findQueueIndex(fresh, playing) : -1
    if (nextIndex < 0) nextIndex = Math.min(indexRef.current, Math.max(0, fresh.length - 1))
    queueRef.current = fresh
    indexRef.current = nextIndex
    setQueue(fresh)
    setIndex(nextIndex)
    setTimeout(() => ytRef.current.refreshSequence(), 0)
  }, [sourcePlaylist])

  const playPlaylist = useCallback((playlist, track = null) => {
    const q = queueFromPlaylist(playlist)
    if (!q.length) { setNote('Playlist này chưa có bài.'); return }
    queueRef.current = q
    setQueue(q)
    setSourceId(playlist.id)
    let i = track ? q.findIndex((item) => (track.recordId ? item.recordId === track.recordId : sameTrack(item, track))) : -1
    if (i < 0) { const { sort: s, seed: sd } = optionsRef.current; i = queueIndexesBySort(q, s, sd)[0] }
    ytRef.current.resetSequence?.()
    playAt(i)
    setTab('now')
  }, [playAt])

  // ---- Màn hình khóa: giống hệt cách app chính đang chạy tốt (chỉ cập nhật
  // khi đổi bài / đổi tên / phát-dừng, không báo vị trí liên tục). ----
  const sourceName = sourcePlaylist?.name || ''
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
    try {
      const title = yt.nowTitle || current?.title || titles[current?.videoId]
      if (title && typeof window.MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title,
          artist: 'Dưới Tán Thông',
          album: sourceName || 'Nghe nhạc',
          artwork: current?.videoId
            ? [{ src: videoThumb(current.videoId, 'hqdefault'), sizes: '480x360', type: 'image/jpeg' }]
            : [],
        })
      }
      navigator.mediaSession.playbackState = yt.playing ? 'playing' : 'paused'
      const { currentTime, duration } = yt.getProgress()
      if (duration > 0) navigator.mediaSession.setPositionState({
        duration,
        playbackRate: 1,
        position: Math.min(Math.max(0, currentTime || 0), duration),
      })
    } catch { /* ignore */ }
  }, [current, sourceName, yt.nowTitle, yt.playing, yt]) // eslint-disable-line react-hooks/exhaustive-deps

  const togglePlayRef = useRef(togglePlay); togglePlayRef.current = togglePlay
  const stepRef = useRef(step); stepRef.current = step
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return undefined
    const register = () => {
      registerLockScreenActions(navigator.mediaSession, {
        play: () => { debugLog('lock-action', 'play'); return ytRef.current.current ? ytRef.current.play() : togglePlayRef.current() },
        pause: () => { debugLog('lock-action', 'pause'); ytRef.current.pause() },
        previoustrack: () => { debugLog('lock-action', 'previoustrack'); stepRef.current('previous') },
        nexttrack: () => { debugLog('lock-action', 'nexttrack'); stepRef.current('next') },
        seekto: (details) => {
          if (Number.isFinite(details.seekTime)) ytRef.current.seekTo(details.seekTime)
        },
      })
    }
    register()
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
    }
  }, [yt.current, yt.playing, yt.nowTitle])

  // ---- Thêm nhạc ----
  const addTracks = useCallback(async (text, target, newName) => {
    const seen = new Set()
    const parsed = String(text || '').split(/[\s,]+/).map((part) => parseYouTube(part)).filter((item) => {
      if (!item) return false
      const id = item.type === 'playlist' ? `p:${item.playlistId}` : `v:${item.videoId}`
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    if (!parsed.length) { setNote('Không thấy link YouTube hợp lệ.'); return false }
    const stamp = Date.now()
    const tracks = await Promise.all(parsed.map(async (item, i) => (item.type === 'playlist'
      ? { kind: 'playlist', playlistId: item.playlistId, title: 'Playlist YouTube', recordId: uid(), addedAt: stamp + i }
      : { kind: 'video', videoId: item.videoId, title: titles[item.videoId] || await withTimeout(fetchVideoTitle(item.videoId), 6000) || '', recordId: uid(), addedAt: stamp + i })))
    if (target === '__queue__') {
      const extra = tracks.map((track) => ({ ...track, key: `q:${track.recordId}` }))
      const base = sourceId ? queueRef.current.map((track) => ({ ...track, sourcePlaylistId: undefined })) : queueRef.current
      const next = [...base, ...extra]
      setSourceId(null)
      queueRef.current = next
      setQueue(next)
      setNote(`Đã thêm ${tracks.length} bài vào danh sách đang nghe.`)
      if (!ytRef.current.current) playAt(next.length - extra.length)
      else setTimeout(() => ytRef.current.refreshSequence(), 0)
      return true
    }
    if (target === '__new__') {
      const name = String(newName || '').trim() || `Playlist ${new Date().toLocaleDateString('vi-VN')}`
      const ok = await room.createPlaylist(name, tracks)
      setNote(ok ? `Đã tạo playlist “${name}” với ${tracks.length} bài.` : 'Tạo playlist lỗi, thử lại nhé.')
      return ok
    }
    const playlist = room.playlists.find((pl) => pl.id === target)
    if (!playlist) { setNote('Không tìm thấy playlist.'); return false }
    const ok = await room.updateTracks(playlist.id, [...playlist.tracks, ...tracks])
    setNote(ok ? `Đã thêm ${tracks.length} bài vào “${playlist.name}”.` : 'Lưu playlist lỗi, thử lại nhé.')
    return ok
  }, [titles, sourceId, room, playAt])

  const orderedQueue = useMemo(() => queueIndexesBySort(queue, sort, seed), [queue, sort, seed])
  const position = orderedQueue.indexOf(index)
  const duration = progress.duration || 0

  return (
    <div className="m-app">
      <div className="m-bg" style={{ backgroundImage: `url(${backgroundUrl})` }} aria-hidden="true" />

      <header className="m-head">
        <div>
          <h1>Dưới Tán Thông</h1>
          <p>Nghe nhạc · tắt màn hình vẫn phát tiếp</p>
        </div>
        <span className={`m-dot m-dot--${room.status}`} title={room.status === 'online' ? 'Đã đồng bộ playlist' : 'Đang kết nối playlist'} />
      </header>

      <section className="m-now" aria-label="Đang phát">
        <div className="m-now__art">
          {current?.videoId ? <img src={videoThumb(current.videoId, 'hqdefault')} alt="" /> : <span>♫</span>}
        </div>
        <div className="m-now__meta">
          <small>{sourceName ? `Playlist · ${sourceName}` : 'Danh sách đang nghe'}</small>
          <h2 title={nameOf(current)}>{current ? (yt.nowTitle || nameOf(current)) : 'Chưa chọn bài'}</h2>
          <small>{queue.length ? `${Math.max(0, position) + 1} / ${queue.length}` : 'Mở tab Playlist hoặc Thêm nhạc để bắt đầu'}</small>
        </div>
        <div className="m-progress">
          <span>{formatTime(progress.currentTime)}</span>
          <input type="range" min="0" max={duration || 0.1} step="0.5" value={Math.min(progress.currentTime || 0, duration || 0.1)}
            disabled={!duration} onChange={(e) => yt.seekTo(Number(e.target.value))} aria-label="Tua bài hát" />
          <span>{formatTime(duration)}</span>
        </div>
        <div className="m-controls">
          <button className={`m-btn m-btn--ghost ${repeat !== 'off' ? 'is-on' : ''}`} onClick={() => setRepeat((r) => NEXT_REPEAT[r])}
            title={REPEAT_LABEL[repeat]} aria-label={`Chế độ lặp: ${REPEAT_LABEL[repeat]}`}>
            {repeat === 'one' ? <IconRepeatOne /> : <IconRepeat />}
          </button>
          <button className="m-btn" onClick={() => step('previous')} disabled={!queue.length} aria-label="Bài trước"><IconPrev /></button>
          <button className="m-btn m-btn--main" onClick={togglePlay} aria-label={yt.playing ? 'Dừng' : 'Phát'}>
            {yt.playing ? <IconPause /> : <IconPlay />}
          </button>
          <button className="m-btn" onClick={() => step('next')} disabled={!queue.length} aria-label="Bài sau"><IconNext /></button>
          <span className="m-repeat-label">{REPEAT_LABEL[repeat]}</span>
        </div>
      </section>

      <nav className="m-tabs" role="tablist">
        {[['now', `Đang nghe · ${queue.length}`], ['playlists', `Playlist · ${room.playlists.length}`], ['add', '＋ Thêm nhạc']].map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'is-active' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>

      <main className="m-panel">
        {room.error && <p className="m-error">{room.error}</p>}
        {tab === 'now' && (
          <QueueView queue={queue} order={orderedQueue} index={index} nameOf={nameOf} sort={sort}
            onSort={(value) => { setSort(value); if (value === 'random') setSeed((s) => s + 1) }}
            onReshuffle={() => { setSort('random'); setSeed((s) => s + 1) }}
            onPlay={playAt}
            onRemove={sourceId ? null : (i) => setQueue((q) => {
              const next = q.filter((_, j) => j !== i)
              setIndex((cur) => (i < cur ? cur - 1 : Math.min(cur, Math.max(0, next.length - 1))))
              return next
            })} />
        )}
        {tab === 'playlists' && (
          <PlaylistsView playlists={room.playlists} nameOf={nameOf} activeId={sourceId} status={room.status}
            onPlay={playPlaylist}
            onRename={(pl) => {
              const name = window.prompt('Tên playlist mới', pl.name)
              if (name && name.trim() && name.trim() !== pl.name) room.renamePlaylist(pl.id, name.trim())
            }}
            onDelete={(pl) => {
              if (!window.confirm(`Xóa playlist “${pl.name}”? Không thể hoàn tác.`)) return
              room.deletePlaylist(pl.id)
              if (sourceId === pl.id) setSourceId(null)
            }}
            onRemoveTrack={(pl, trackIndex) => {
              const track = pl.tracks[trackIndex]
              if (!window.confirm(`Xóa “${nameOf(track)}” khỏi playlist?`)) return
              room.updateTracks(pl.id, pl.tracks.filter((_, j) => j !== trackIndex))
            }}
            onAdd={() => setTab('add')} />
        )}
        {tab === 'add' && (
          <AddView playlists={room.playlists} defaultTarget={sourceId || (room.playlists[0]?.id ?? '__new__')} onAdd={addTracks} />
        )}
      </main>

      {note && <div className="m-toast" role="status">{note}</div>}
      {/* Trình phát YouTube: luôn có mặt (ẩn ngoài màn hình) để nhạc không bị ngắt. */}
      <div className="m-yt" aria-hidden="true"><div id="yt-frame" /></div>
    </div>
  )
}

function Thumb({ track }) {
  return track?.videoId
    ? <img className="m-thumb" src={videoThumb(track.videoId, 'default')} alt="" loading="lazy" />
    : <span className="m-thumb m-thumb--list">≡</span>
}

function QueueView({ queue, order, index, nameOf, sort, onSort, onReshuffle, onPlay, onRemove }) {
  if (!queue.length) return <p className="m-empty">Chưa có bài nào. Chọn một playlist hoặc thêm link YouTube.</p>
  return (
    <>
      <div className="m-row m-row--tools">
        <label>Sắp xếp
          <select value={sort} onChange={(e) => onSort(e.target.value)}>
            {SORTS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        {sort === 'random' && <button className="m-link" onClick={onReshuffle}>Trộn lại</button>}
      </div>
      <ol className="m-list">
        {order.map((queueIndex, rank) => {
          const track = queue[queueIndex]
          return (
            <li key={track.key || queueIndex} className={queueIndex === index ? 'is-current' : ''}>
              <button className="m-item" onClick={() => onPlay(queueIndex)}>
                <span className="m-rank">{String(rank + 1).padStart(2, '0')}</span>
                <Thumb track={track} />
                <span className="m-name">{nameOf(track)}</span>
              </button>
              {onRemove && <button className="m-x" onClick={() => onRemove(queueIndex)} aria-label="Bỏ khỏi danh sách">✕</button>}
            </li>
          )
        })}
      </ol>
    </>
  )
}

function PlaylistsView({ playlists, nameOf, activeId, status, onPlay, onRename, onDelete, onRemoveTrack, onAdd }) {
  const [openId, setOpenId] = useState(null)
  if (!playlists.length) {
    return (
      <div className="m-empty">
        <p>{status === 'online' ? 'Chưa có playlist nào.' : 'Đang tải playlist…'}</p>
        <button className="m-cta" onClick={onAdd}>＋ Tạo playlist từ link YouTube</button>
      </div>
    )
  }
  return (
    <ul className="m-list m-list--playlists">
      {playlists.map((pl) => {
        const open = openId === pl.id
        const first = pl.tracks.find((track) => track?.videoId)
        return (
          <li key={pl.id} className={`m-pl ${activeId === pl.id ? 'is-current' : ''}`}>
            <div className="m-pl__head">
              <button className="m-item" onClick={() => onPlay(pl)} title="Phát playlist này">
                <Thumb track={first} />
                <span className="m-name">
                  {pl.name}
                  <small>{pl.tracks.length} bài{activeId === pl.id ? ' · đang nghe' : ''}</small>
                </span>
              </button>
              <button className="m-link" onClick={() => setOpenId(open ? null : pl.id)} aria-expanded={open}>{open ? 'Đóng' : 'Bài'}</button>
            </div>
            {open && (
              <div className="m-pl__body">
                <ol className="m-list m-list--inner">
                  {pl.tracks.map((track, i) => (
                    <li key={track.recordId || `${track.videoId}-${i}`}>
                      <button className="m-item" onClick={() => onPlay(pl, track)}>
                        <Thumb track={track} />
                        <span className="m-name">{nameOf(track)}</span>
                      </button>
                      <button className="m-x" onClick={() => onRemoveTrack(pl, i)} aria-label="Xóa khỏi playlist">✕</button>
                    </li>
                  ))}
                  {!pl.tracks.length && <li className="m-empty">Playlist trống.</li>}
                </ol>
                <div className="m-row">
                  <button className="m-link" onClick={() => onRename(pl)}>Đổi tên</button>
                  <button className="m-link m-link--danger" onClick={() => onDelete(pl)}>Xóa playlist</button>
                </div>
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function AddView({ playlists, defaultTarget, onAdd }) {
  const [text, setText] = useState('')
  const [target, setTarget] = useState(defaultTarget)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const validTarget = target === '__new__' || target === '__queue__' || playlists.some((pl) => pl.id === target) ? target : '__new__'
  const submit = async (event) => {
    event.preventDefault()
    if (busy || !text.trim()) return
    setBusy(true)
    const ok = await onAdd(text, validTarget, newName)
    setBusy(false)
    if (ok) { setText(''); setNewName('') }
  }
  return (
    <form className="m-add" onSubmit={submit}>
      <label>Link YouTube <small>(mỗi dòng một link, dán nhiều link cùng lúc được)</small>
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)}
          placeholder="https://youtu.be/…&#10;https://www.youtube.com/watch?v=…" />
      </label>
      <label>Thêm vào
        <select value={validTarget} onChange={(e) => setTarget(e.target.value)}>
          {playlists.map((pl) => <option key={pl.id} value={pl.id}>♫ {pl.name} ({pl.tracks.length})</option>)}
          <option value="__new__">＋ Playlist mới…</option>
          <option value="__queue__">▶ Chỉ nghe tạm (không lưu)</option>
        </select>
      </label>
      {validTarget === '__new__' && (
        <label>Tên playlist mới
          <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Ví dụ: Nhạc đêm mưa" />
        </label>
      )}
      <button className="m-cta" type="submit" disabled={busy || !text.trim()}>{busy ? 'Đang lấy tên bài…' : 'Thêm'}</button>
    </form>
  )
}
