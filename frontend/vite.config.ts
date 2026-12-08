import { fileURLToPath, URL } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// 静态研判工作台位于 public/desk/（含研判主页 index.html 与窄屏交接
// handoff.html）。Vite 的 SPA 回退会把 /desk/ 当成 Vue 路由
// （/:moduleKey=desk）导致报错，这里在内部中间件之前直接返回对应静态入口，
// 保证 /desk、/desk/、/desk/handoff 等常见入口都能打开。
function deskDirectoryPlugin(): Plugin {
  const deskRoot = fileURLToPath(new URL('./public/desk/', import.meta.url))
  const entryMap: Record<string, string> = {
    '/desk': 'index.html',
    '/desk/': 'index.html',
    '/desk/handoff': 'handoff.html',
    '/desk/handoff/': 'handoff.html',
  }
  return {
    name: 'desk-directory-index',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (pathname === '/handoff') {
          res.writeHead(302, { Location: '/desk/handoff.html' })
          res.end()
          return
        }
        const entry = entryMap[pathname]
        if (entry) {
          const file = `${deskRoot}${entry}`
          if (existsSync(file)) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            res.end(readFileSync(file))
            return
          }
        }
        next()
      })
    },
  }
}

// 后端地址默认取本文件里写的端口，起服务时可以用 VITE_PROXY_TARGET 覆盖，
// 这样换端口调试或做启动探针时前端不用改代码。
const proxyTarget = process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:8000'

export default defineConfig({
  plugins: [vue(), deskDirectoryPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // 关掉自动打开页面：起服务时只打印地址，不拉起浏览器
    open: false,
    strictPort: false,
    proxy: {
      '/api': {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
})
