import { defineConfig } from '@tarojs/cli';
import path from 'node:path';

const rawTransport = (process.env.TARO_APP_TRANSPORT || 'http').trim().toLowerCase();
if (rawTransport !== 'http' && rawTransport !== 'cloudrun') {
  throw new Error(`Invalid TARO_APP_TRANSPORT="${process.env.TARO_APP_TRANSPORT}", expected "http" or "cloudrun"`);
}
const apiBase = (process.env.TARO_APP_API_BASE || process.env.TARO_APP_API_ORIGIN || 'http://localhost:3000').trim();

const h5Port = Number(process.env.H5_PORT || 10086);

// 端口与 contracts/src/routes.ts 的 PORTS 保持一致（支持通过 H5_PORT / TARO_APP_API_BASE 切换到空闲隔离端口）
export default defineConfig(async () => ({
  projectName: 'yunling-miniapp',
  date: '2026-11-11',
  designWidth: 750,
  deviceRatio: { 640: 2.34 / 2, 750: 1, 375: 2, 828: 1.81 / 2 },
  sourceRoot: 'src',
  outputRoot: `dist/${process.env.TARO_ENV}`,
  plugins: [],
  defineConstants: {
    // http 模式后端基址（兼容本地 localhost:3000、局域网与备案 HTTPS 域名）
    API_BASE: JSON.stringify(apiBase),
    API_ORIGIN: JSON.stringify(apiBase),
    // auto：http 模式下探测后端，不通降级内置演示数据；cloudrun 模式直连云托管容器；mock 为强制离线演示
    API_MODE: JSON.stringify(process.env.TARO_APP_API_MODE || 'auto'),
    // 网络传输通道：http（wx.request / Taro.request）| cloudrun（wx.cloud.callContainer 免域名免备案）
    API_TRANSPORT: JSON.stringify(rawTransport),
    CLOUD_ENV: JSON.stringify((process.env.TARO_APP_CLOUD_ENV || '').trim()),
    CLOUD_SERVICE: JSON.stringify((process.env.TARO_APP_CLOUD_SERVICE || 'yunling-api').trim()),
  },
  alias: {
    // 小程序读契约的构建产物（CommonJS），改契约后需先在根目录执行 npm run build:contracts
    '@yunling/contracts': path.resolve(__dirname, '../../../contracts/dist/index.js'),
    '@': path.resolve(__dirname, '../src'),
  },
  framework: 'react',
  // 依赖预编译在当前 Node 版本下会报错，关掉后开发模式可正常启动
  compiler: { type: 'webpack5', prebundle: { enable: false } },
  cache: { enable: false },
  mini: {
    postcss: { pxtransform: { enable: true, config: {} }, cssModules: { enable: false } },
  },
  h5: {
    publicPath: '/',
    staticDirectory: 'static',
    router: { mode: 'hash' },
    devServer: { host: '0.0.0.0', port: h5Port, open: false },
    postcss: { autoprefixer: { enable: true, config: {} }, cssModules: { enable: false } },
  },
}));
