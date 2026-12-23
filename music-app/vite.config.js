import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// App "chỉ nghe nhạc": build từ thư mục music-app/ vào dist/nghe-nhac/ (cùng lần
// deploy với app chính), dùng chung code trình phát (src/hooks, src/lib).
// Tên miền dalatmusic.vercel.app được vercel.json đưa vào đây (link cũ
// duoi-tan-thong-nghe-nhac.vercel.app tự chuyển sang).
const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  root,
  base: '/nghe-nhac/',
  publicDir: false,
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('../dist/nghe-nhac', import.meta.url)),
    emptyOutDir: true,
  },
  server: { fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] } },
})
