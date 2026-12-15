import type { CapacitorConfig } from '@capacitor/cli'
import { KeyboardResize } from '@capacitor/keyboard'

/** 真机实时联调可选覆盖：设置 CAPACITOR_DEV_SERVER_URL=http://192.168.x.x:5173 后执行 cap sync */
const devServerUrl = process.env.CAPACITOR_DEV_SERVER_URL?.trim()

const config: CapacitorConfig = {
  appId: 'com.tizhou.app',
  appName: '题舟',
  webDir: 'dist-web',
  server: {
    // Android 使用 https://localhost、iOS 使用 capacitor://localhost，与服务端默认放行的移动壳 Origin 一致
    androidScheme: 'https',
    iosScheme: 'capacitor',
    hostname: 'localhost',
    ...(devServerUrl
      ? {
          url: devServerUrl,
          cleartext: devServerUrl.startsWith('http://')
        }
      : {})
  },
  plugins: {
    StatusBar: {
      // WebView 铺到状态栏下方，顶部安全区由 CSS env(safe-area-inset-top) 让开
      overlaysWebView: true,
      style: 'DEFAULT',
      backgroundColor: '#f5f1e8'
    },
    Keyboard: {
      // 原生层收缩 WebView 高度；若未收缩，viewport.ts 会通过 --tz-keyboard-inset 自动兜底
      resize: KeyboardResize.Native,
      resizeOnFullScreen: true
    }
  }
}

export default config
