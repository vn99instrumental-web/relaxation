import { useEffect, useRef, useState, useCallback, useMemo, useSyncExternalStore } from 'react'
import { sequenceContinuesAfter, sequencePositionOf, upcomingVideoIds } from '../lib/playbackSequence'
import { debugLog, startPlaybackDebug } from '../lib/playbackDebug'

// iOS có thể chặn phát nhạc nền của web/YouTube. Khi bị tự dừng lúc khóa màn,
// trên iOS chỉ thử phát lại ít lần (xem onStateChange PAUSED).
const IS_IOS = (() => {
  try {
    const ua = navigator.userAgent || ''
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  } catch { return false }
})()

// Nạp script IFrame API của YouTube đúng 1 lần.
let apiPromise = null
function loadYouTubeAPI() {
  if (apiPromise) return apiPromise
  apiPromise = new Promise((resolve) => {
    if (window.YT && window.YT.Player) {
      resolve(window.YT)
      return
    }
    const prev = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev()
      resolve(window.YT)
    }
    const tag = document.createElement('script')
    tag.src = 'https://www.youtube.com/iframe_api'
    document.head.appendChild(tag)
  })
  return apiPromise
}

function applyTrack(player, track, autoplay) {
  if (!player || !track) return false
  const method = track.kind === 'playlist'
    ? (autoplay ? 'loadPlaylist' : 'cuePlaylist')
    : (autoplay ? 'loadVideoById' : 'cueVideoById')
  if (typeof player[method] !== 'function') return false
  if (track.kind === 'playlist') player[method]({ list: track.playlistId, listType: 'playlist', index: 0 })
  else player[method](track.videoId)
  return true
}

// Quản lý 1 player YouTube ẩn + hàng chờ do mình tự điều khiển.
// Mỗi track: { key, kind: 'video'|'playlist', videoId?, playlistId?, title }
export function useYouTube(mountId, enabled = true) {
  useEffect(() => { startPlaybackDebug(typeof location !== 'undefined' ? location.host : 'app') }, [])
  const playerRef = useRef(null)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(null) // track đang phát
  const [nowTitle, setNowTitle] = useState('')
  const [buffering, setBuffering] = useState(false)
  const progressRef = useRef({ currentTime: 0, duration: 0 })
  const progressListenersRef = useRef(new Set())
  const currentRef = useRef(null)
  const onEndedRef = useRef(() => {})
  const onErrorRef = useRef(() => {})
  const errorHandledRef = useRef(false)
  const pendingTrackRef = useRef(null)
  // Chuỗi phát nạp sẵn trong YouTube: { tracks, loop, position }. App cung cấp
  // cách dựng chuỗi (theo thứ tự + chế độ lặp) và nhận báo khi YouTube tự chuyển bài.
  const sequenceRef = useRef(null)
  const sequenceBuilderRef = useRef(null)
  const onAdvanceRef = useRef(() => {})
  // Giữ nhạc chạy nền: khi trình duyệt tự DỪNG lúc tab bị ẩn/khóa màn mà mình
  // vẫn muốn phát, thử phát lại (có giới hạn để tránh lặp vô hạn trên máy chặn).
  const intendedPlayingRef = useRef(false)
  const resumeTriesRef = useRef(0)
  const resumeTimerRef = useRef(null)
  const setProgress = useCallback((currentTime, duration = progressRef.current.duration) => {
    progressRef.current = { currentTime: Number(currentTime) || 0, duration: Number(duration) || 0 }
    progressListenersRef.current.forEach((listener) => listener())
  }, [])
  const subscribeProgress = useCallback((listener) => {
    progressListenersRef.current.add(listener)
    return () => progressListenersRef.current.delete(listener)
  }, [])
  const getProgress = useCallback(() => progressRef.current, [])

  // Nạp một bài: nếu bài đã nằm trong chuỗi đang nạp thì chỉ nhảy tới vị trí đó
  // (playVideoAt) — iPhone cho phép kể cả khi khóa màn. Nếu không thì dựng chuỗi
  // mới và nạp cả chuỗi (loadPlaylist/cuePlaylist). Không dựng được -> kiểu cũ.
  const loadTrack = useCallback((player, track, autoplay, startSeconds = 0) => {
    if (!player || !track) return false
    const seq = sequenceRef.current
    if (autoplay && !startSeconds && seq && track.kind === 'video' && typeof player.playVideoAt === 'function') {
      const position = sequencePositionOf(seq, track)
      if (position >= 0) {
        seq.position = position
        player.playVideoAt(position)
        return true
      }
    }
    const built = track.kind === 'video' ? sequenceBuilderRef.current?.(track) : null
    const method = autoplay ? 'loadPlaylist' : 'cuePlaylist'
    if (built?.tracks?.length && typeof player[method] === 'function') {
      player[method](built.tracks.map((item) => item.videoId), built.index || 0, startSeconds || 0)
      try { player.setLoop?.(Boolean(built.loop)) } catch { /* ignore */ }
      sequenceRef.current = { tracks: built.tracks, loop: Boolean(built.loop), position: built.index || 0 }
      return true
    }
    sequenceRef.current = null
    try { player.setLoop?.(false) } catch { /* ignore */ }
    return applyTrack(player, track, autoplay)
  }, [])

  // YouTube tự chuyển sang bài khác trong chuỗi -> cập nhật bài hiện tại và báo App.
  const syncSequencePosition = useCallback(() => {
    const seq = sequenceRef.current
    const player = playerRef.current
    if (!seq || !player || typeof player.getPlaylistIndex !== 'function') return
    let position
    try { position = player.getPlaylistIndex() } catch { return }
    if (!Number.isInteger(position) || position < 0 || position >= seq.tracks.length || position === seq.position) return
    seq.position = position
    const track = seq.tracks[position]
    errorHandledRef.current = false
    currentRef.current = track
    setCurrent(track)
    setNowTitle(track.title || '')
    onAdvanceRef.current(track)
  }, [])

  useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    loadYouTubeAPI().then((YT) => {
      if (cancelled) return
      playerRef.current = new YT.Player(mountId, {
        height: '100%',
        width: '100%',
        playerVars: {
          autoplay: 0,
          controls: 1,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
        },
        events: {
          onReady: (event) => {
            setReady(true)
            const pending = pendingTrackRef.current
            if (pending && loadTrack(event.target, pending.track, pending.autoplay)) pendingTrackRef.current = null
          },
          onStateChange: (e) => {
            const S = window.YT.PlayerState
            try {
              debugLog('yt-state', {
                s: e.data,
                i: e.target?.getPlaylistIndex?.(),
                vid: e.target?.getVideoData?.()?.video_id,
                at: Math.round(Number(e.target?.getCurrentTime?.()) || 0),
                want: intendedPlayingRef.current,
              })
            } catch { /* ignore */ }
            if (e.data === S.PLAYING || e.data === S.BUFFERING || e.data === S.UNSTARTED) syncSequencePosition()
            if (e.data === S.PLAYING) {
              setPlaying(true)
              setBuffering(false)
              intendedPlayingRef.current = true
              try {
                const d = playerRef.current.getVideoData()
                if (d && d.title) setNowTitle(d.title)
                setProgress(progressRef.current.currentTime, Number(playerRef.current.getDuration()) || 0)
              } catch { /* ignore */ }
            } else if (e.data === S.PAUSED) {
              setPlaying(false)
              // Bị tự dừng khi tab ẩn/khóa màn (người dùng không bấm dừng) -> thử
              // phát tiếp. iPhone: chỉ thử 2 lần, cách 1 giây, để không đánh nhau
              // với hệ điều hành nếu nó thật sự chặn phát nền.
              const hidden = typeof document !== 'undefined' && document.visibilityState !== 'visible'
              const maxTries = IS_IOS ? 2 : 10
              if (hidden && intendedPlayingRef.current && resumeTriesRef.current < maxTries) {
                resumeTriesRef.current += 1
                debugLog('auto-resume-scheduled', resumeTriesRef.current)
                clearTimeout(resumeTimerRef.current)
                resumeTimerRef.current = setTimeout(() => {
                  if (!intendedPlayingRef.current) return
                  debugLog('auto-resume-call', resumeTriesRef.current)
                  try { playerRef.current?.playVideo() } catch (err) { debugLog('auto-resume-error', String(err)) }
                }, IS_IOS ? 1000 : 350)
              }
            } else if (e.data === S.BUFFERING) {
              setBuffering(true)
            } else if (e.data === S.ENDED) {
              // Còn bài trong chuỗi (hoặc đang lặp) -> để YouTube tự chuyển, KHÔNG
              // để App nạp bài mới (iPhone chặn nạp video khi khóa màn).
              if (sequenceContinuesAfter(sequenceRef.current)) return
              setPlaying(false)
              onEndedRef.current()
            }
          },
          onError: (e) => {
            debugLog('yt-error', e?.data)
            // YouTube có thể phát nhiều sự kiện lỗi liên tiếp cho cùng một link.
            if (errorHandledRef.current) return
            errorHandledRef.current = true
            setPlaying(false)
            setBuffering(false)
            onErrorRef.current(e?.data, currentRef.current)
          },
        },
      })
    })
    return () => {
      cancelled = true
      try { playerRef.current?.destroy() } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, mountId, setProgress, loadTrack, syncSequencePosition])

  // Ẩn/khóa màn: cho phép một loạt lần thử phát-lại mới. Quay lại tab mà vẫn
  // muốn phát nhưng đã bị dừng -> phát tiếp ngay.
  useEffect(() => {
    const onVis = () => {
      resumeTriesRef.current = 0
      if (document.visibilityState !== 'visible') {
        // Ghi trạng thái trình phát vài lần ngay sau khi khóa màn.
        ;[300, 1000, 2000, 4000, 8000].forEach((ms) => setTimeout(() => {
          try { debugLog('hidden-sample', { ms, s: playerRef.current?.getPlayerState?.(), want: intendedPlayingRef.current }) } catch { /* ignore */ }
        }, ms))
      }
      if (document.visibilityState === 'visible' && intendedPlayingRef.current) {
        try {
          const S = window.YT?.PlayerState
          if (playerRef.current?.getPlayerState?.() !== S?.PLAYING) playerRef.current?.playVideo()
        } catch { /* ignore */ }
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => { document.removeEventListener('visibilitychange', onVis); clearTimeout(resumeTimerRef.current) }
  }, [])

  const playTrack = useCallback((track) => {
    const p = playerRef.current
    if (!track) return
    debugLog('cmd', { playTrack: track.videoId || track.playlistId, inSeq: Boolean(sequenceRef.current && sequencePositionOf(sequenceRef.current, track) >= 0) })
    errorHandledRef.current = false
    intendedPlayingRef.current = true
    resumeTriesRef.current = 0
    currentRef.current = track
    setCurrent(track)
    setNowTitle(track.title || '')
    setProgress(0, 0)
    if (!loadTrack(p, track, true)) pendingTrackRef.current = { track, autoplay: true }
  }, [setProgress, loadTrack])

  useEffect(() => {
    if (!ready) return undefined
    const readProgress = () => {
      try {
        const p = playerRef.current
        setProgress(Number(p?.getCurrentTime?.()) || 0, Number(p?.getDuration?.()) || 0)
      } catch { /* ignore */ }
    }
    readProgress()
    const timer = window.setInterval(readProgress, 500)
    return () => window.clearInterval(timer)
  }, [ready, setProgress])

  const cueTrack = useCallback((track) => {
    const p = playerRef.current
    if (!track) return
    errorHandledRef.current = false
    intendedPlayingRef.current = false
    currentRef.current = track
    setCurrent(track)
    setNowTitle(track.title || '')
    setProgress(0, 0)
    if (!loadTrack(p, track, false)) pendingTrackRef.current = { track, autoplay: false }
  }, [setProgress, loadTrack])

  const play = useCallback(() => {
    debugLog('cmd', 'play')
    intendedPlayingRef.current = true
    resumeTriesRef.current = 0
    try { playerRef.current?.playVideo() } catch { /* ignore */ }
  }, [])
  const pause = useCallback(() => {
    debugLog('cmd', 'pause')
    intendedPlayingRef.current = false
    clearTimeout(resumeTimerRef.current)
    try { playerRef.current?.pauseVideo() } catch { /* ignore */ }
  }, [])
  const toggle = useCallback(() => {
    const p = playerRef.current
    if (!p) return
    const S = window.YT.PlayerState
    debugLog('cmd', 'toggle')
    if (p.getPlayerState() === S.PLAYING) {
      intendedPlayingRef.current = false
      clearTimeout(resumeTimerRef.current)
      p.pauseVideo()
    } else {
      intendedPlayingRef.current = true
      resumeTriesRef.current = 0
      p.playVideo()
    }
  }, [])

  const setVolume = useCallback((v) => {
    try { playerRef.current?.setVolume(Math.round(v)) } catch { /* ignore */ }
  }, [])

  const seekTo = useCallback((seconds) => {
    const value = Number(seconds)
    if (!Number.isFinite(value)) return
    try {
      playerRef.current?.seekTo(Math.max(0, value), true)
      setProgress(Math.max(0, value))
    } catch { /* ignore */ }
  }, [setProgress])

  const stop = useCallback(() => {
    debugLog('cmd', 'stop')
    intendedPlayingRef.current = false
    clearTimeout(resumeTimerRef.current)
    try { playerRef.current?.stopVideo() } catch { /* ignore */ }
    sequenceRef.current = null
    currentRef.current = null
    setCurrent(null)
    setNowTitle('')
    setProgress(0, 0)
    setPlaying(false)
    setBuffering(false)
  }, [setProgress])

  const setOnEnded = useCallback((fn) => { onEndedRef.current = fn }, [])
  const setSequenceBuilder = useCallback((fn) => { sequenceBuilderRef.current = fn }, [])
  const setOnAdvance = useCallback((fn) => { onAdvanceRef.current = fn || (() => {}) }, [])

  // Đổi chế độ lặp / cách sắp xếp khi đang nghe: dựng lại chuỗi từ bài hiện tại.
  // Thứ tự không đổi -> chỉ cập nhật lặp. Chỉ làm khi màn hình đang mở.
  const refreshSequence = useCallback(() => {
    const player = playerRef.current
    const track = currentRef.current
    const seq = sequenceRef.current
    if (!player || !track || track.kind !== 'video') return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    const built = sequenceBuilderRef.current?.(track)
    if (!built?.tracks?.length) {
      if (seq) { seq.loop = false; try { player.setLoop?.(false) } catch { /* ignore */ } }
      return
    }
    const nextIds = built.tracks.map((item) => item.videoId)
    if (seq && Boolean(seq.loop) === Boolean(built.loop) && upcomingVideoIds(seq).join('|') === nextIds.join('|')) return
    let state
    let startSeconds = 0
    try { state = player.getPlayerState?.(); startSeconds = Number(player.getCurrentTime?.()) || 0 } catch { /* ignore */ }
    const S = window.YT?.PlayerState
    const wasPlaying = state === S?.PLAYING || state === S?.BUFFERING
    sequenceRef.current = null
    loadTrack(player, track, wasPlaying, startSeconds)
    if (!wasPlaying) { try { player.seekTo?.(startSeconds, true) } catch { /* ignore */ } }
  }, [loadTrack])
  const setOnError = useCallback((fn) => { onErrorRef.current = fn }, [])

  return useMemo(() => ({
    ready, playing, buffering, current, nowTitle, subscribeProgress, getProgress,
    playTrack, cueTrack, play, pause, toggle, stop, seekTo, setVolume, setOnEnded, setOnError,
    setSequenceBuilder, setOnAdvance, refreshSequence,
  }), [ready, playing, buffering, current, nowTitle, subscribeProgress, getProgress,
    playTrack, cueTrack, play, pause, toggle, stop, seekTo, setVolume, setOnEnded, setOnError,
    setSequenceBuilder, setOnAdvance, refreshSequence])
}

export function useYouTubeProgress(yt) {
  return useSyncExternalStore(yt.subscribeProgress, yt.getProgress, yt.getProgress)
}
