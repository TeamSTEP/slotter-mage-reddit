import { useCallback, useEffect, useRef, useState } from 'react';
import type { UnityInstance } from '../unity';

const BUILD = '/game/Build';

// The GameObject hosting the RedditGameManager MonoBehaviour, and therefore the
// target of every host -> Unity SendMessage call.
export const UNITY_GAME_OBJECT = 'RedditGameManager';

const loadScript = (src: string) =>
  new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.body.appendChild(s);
  });

export const useUnity = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const instanceRef = useRef<UnityInstance | null>(null);
  const startedRef = useRef(false); // StrictMode mounts twice; Unity must boot once
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || startedRef.current) return;
    startedRef.current = true;

    loadScript(`${BUILD}/build.loader.js`)
      .then(() =>
        createUnityInstance(
          canvas,
          {
            dataUrl: `${BUILD}/build.data.unityweb`,
            frameworkUrl: `${BUILD}/build.framework.js`,
            codeUrl: `${BUILD}/build.wasm.unityweb`,
            streamingAssetsUrl: '/game/StreamingAssets',
            companyName: 'Team STEP GmbH',
            productName: 'SlotterMage',
            productVersion: '0.1.0',
            showBanner: (msg, type) => {
              if (type === 'error') setError(msg);
              else console.warn(msg);
            },
          },
          setProgress
        )
      )
      .then((instance) => {
        instanceRef.current = instance;
      })
      .catch((e: unknown) => setError(String(e)));
  }, []);

  const sendMessage = useCallback((method: string, json: string) => {
    instanceRef.current?.SendMessage(UNITY_GAME_OBJECT, method, json);
  }, []);

  return { canvasRef, instanceRef, progress, error, sendMessage };
};
