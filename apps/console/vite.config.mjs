import { defineConfig } from 'vite'
import tailwind from '@tailwindcss/vite'
export default defineConfig({
  plugins: [tailwind()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/socket.io': {
        target: 'http://127.0.0.1:' + (process.env.OPS_PORT || 4000),
        changeOrigin: true,
        ws: true,
        configure(proxy) {
          proxy.on('proxyReqWs', (up, req) => {
            if (req.headers.origin === 'http://127.0.0.1:5173')
              up.setHeader('origin', 'http://' + up.getHeader('host'))
          })
        },
      },
      '/api': {
        target: 'http://127.0.0.1:' + (process.env.OPS_PORT || 4000),
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (up, req) => {
            if (req.headers.origin === 'http://127.0.0.1:5173')
              up.setHeader('origin', 'http://' + up.getHeader('host'))
          })
        },
      },
    },
  },
})
