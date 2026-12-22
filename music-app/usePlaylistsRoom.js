import { useCallback, useEffect, useRef, useState } from 'react'
import { makeClient } from '../src/lib/supabase'

// Playlist dùng chung với app chính (cùng bảng `playlists`, cùng phòng). Chỉ lo
// playlist: tải, cập nhật realtime, tạo/sửa/đổi tên/xóa. Không đụng tới chat.
const mapPlaylist = (row) => ({
  id: row.id,
  name: row.name || 'Playlist',
  tracks: Array.isArray(row.tracks) ? row.tracks : [],
  ts: new Date(row.updated_at || row.created_at).getTime(),
})

export function usePlaylistsRoom({ url, key, room } = {}) {
  const enabled = Boolean(url && key && room)
  const clientRef = useRef(null)
  const [playlists, setPlaylists] = useState([])
  const [status, setStatus] = useState(enabled ? 'connecting' : 'offline')
  const [error, setError] = useState('')

  const reload = useCallback(async () => {
    const client = clientRef.current
    if (!client) return
    const { data, error: loadError } = await client.from('playlists').select('*').eq('room_id', room)
      .order('updated_at', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false })
    if (loadError) {
      setStatus('error')
      setError(loadError.message || 'Không tải được playlist.')
      return
    }
    setPlaylists((data || []).map(mapPlaylist))
    setStatus('online')
    setError('')
  }, [room])

  useEffect(() => {
    if (!enabled) return undefined
    let client
    try { client = makeClient(url, key) } catch (e) {
      setStatus('error'); setError(String(e?.message || e)); return undefined
    }
    clientRef.current = client
    reload()
    const channel = client.channel(`music-playlists:${room}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'playlists', filter: `room_id=eq.${room}` }, () => reload())
      .subscribe()
    // Quay lại app sau khi khóa màn: tải lại cho chắc (realtime có thể đã ngắt).
    const onVisible = () => { if (document.visibilityState === 'visible') reload() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      try { client.removeChannel(channel) } catch { /* ignore */ }
    }
  }, [enabled, url, key, room, reload])

  const run = useCallback(async (action, fallbackMessage) => {
    const client = clientRef.current
    if (!client) { setError('Chưa kết nối được danh sách dùng chung.'); return false }
    try {
      const { error: actionError } = await action(client)
      if (actionError) throw actionError
      setError('')
      await reload()
      return true
    } catch (e) {
      setError(e?.message || fallbackMessage)
      await reload()
      return false
    }
  }, [reload])

  const createPlaylist = useCallback((name, tracks) => run(
    (client) => client.from('playlists').insert({ room_id: room, name, tracks }), 'Tạo playlist lỗi.',
  ), [run, room])

  const updateTracks = useCallback((id, tracks) => {
    setPlaylists((prev) => prev.map((pl) => (pl.id === id ? { ...pl, tracks } : pl)))
    return run((client) => client.from('playlists')
      .update({ tracks, updated_at: new Date().toISOString() }).eq('room_id', room).eq('id', id), 'Lưu playlist lỗi.')
  }, [run, room])

  const renamePlaylist = useCallback((id, name) => run((client) => client.from('playlists')
    .update({ name, updated_at: new Date().toISOString() }).eq('room_id', room).eq('id', id), 'Đổi tên playlist lỗi.'),
  [run, room])

  const deletePlaylist = useCallback((id) => run((client) => client.from('playlists')
    .delete().eq('room_id', room).eq('id', id), 'Xóa playlist lỗi.'), [run, room])

  return { enabled, status, error, playlists, reload, createPlaylist, updateTracks, renamePlaylist, deletePlaylist }
}
