import { PropsWithChildren, useEffect } from 'react';
import { ensureCloudRunInitialized } from '@/services/api';
import './app.scss';

// cloudrun 模式下在入口尽早初始化微信云托管上下文（防重复初始化与非微信环境自动降级）
ensureCloudRunInitialized();

export default function App({ children }: PropsWithChildren) {
  useEffect(() => {
    ensureCloudRunInitialized();
  }, []);
  return children;
}
