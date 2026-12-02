import type { ReadyEvent, RunFinishedEvent } from '../shared/api';

export type BridgeHandlers = {
  onReady: (payload: ReadyEvent) => void;
  onRunFinished: (payload: RunFinishedEvent) => void;
};

declare global {
  interface Window {
    devvitBridge?: {
      send: (eventName: string, jsonPayload: string) => void;
    };
  }
}

let handlers: BridgeHandlers | null = null;

export function setBridgeHandlers(next: BridgeHandlers): void {
  handlers = next;
}

function dispatch(eventName: string, jsonPayload: string): void {
  if (!handlers) return;

  let payload: unknown = {};
  try {
    payload = JSON.parse(jsonPayload);
  } catch {
    // Malformed payload. 'ready' tolerates an empty object, but a run result must
    // never be fabricated, so runFinished is dropped below.
    if (eventName === 'runFinished') {
      console.warn('[bridge] dropping runFinished with an unparseable payload');
      return;
    }
  }

  switch (eventName) {
    case 'ready':
      handlers.onReady(payload as ReadyEvent);
      break;
    case 'runFinished':
      handlers.onRunFinished(payload as RunFinishedEvent);
      break;
    default:
      console.warn(`[bridge] unhandled Unity event: ${eventName}`);
  }
}

// Installed once at module load so it exists before Unity boots and its first
// "ready" event fires. Re-assignment on hot reload is safe.
window.devvitBridge = { send: dispatch };
