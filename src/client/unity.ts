// Types for the Unity Web loader (public/game/Build/build.loader.js),
// which defines a global `createUnityInstance` once its script has loaded.

export type UnityBannerType = 'error' | 'warning' | 'info';

export type UnityConfig = {
  dataUrl: string;
  frameworkUrl: string;
  codeUrl: string;
  streamingAssetsUrl?: string;
  companyName?: string;
  productName?: string;
  productVersion?: string;
  devicePixelRatio?: number;
  matchWebGLToCanvasSize?: boolean;
  showBanner?: (msg: string, type: UnityBannerType) => void;
};

export type UnityInstance = {
  SendMessage: (
    gameObject: string,
    method: string,
    arg?: string | number
  ) => void;
  SetFullscreen: (on: 0 | 1) => void;
  Quit: () => Promise<void>;
};

declare global {
  function createUnityInstance(
    canvas: HTMLCanvasElement,
    config: UnityConfig,
    onProgress?: (progress: number) => void
  ): Promise<UnityInstance>;
}
