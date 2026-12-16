import type {
  CarryOverSelectedEvent,
  CarryOverSkippedEvent,
  ExitRequestedEvent,
  ReadyEvent,
  RunFinishedEvent,
} from '../shared/api';

export type BridgeHandlers = {
  onReady: (payload: ReadyEvent) => void;
  onRunFinished: (payload: RunFinishedEvent) => void;
  onExitRequested: (payload: ExitRequestedEvent) => void;
  onCarryOverSelected: (payload: CarryOverSelectedEvent) => void;
  onCarryOverSkipped: (payload: CarryOverSkippedEvent) => void;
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
    // never be fabricated, so runFinished and exitRequested are dropped below.
    if (eventName === 'runFinished' || eventName === 'exitRequested') {
      console.warn(`[bridge] dropping ${eventName} with an unparseable payload`);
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
    case 'exitRequested':
      handlers.onExitRequested(payload as ExitRequestedEvent);
      break;
    case 'carryOverSelected':
      handlers.onCarryOverSelected(payload as CarryOverSelectedEvent);
      break;
    case 'carryOverSkipped':
      handlers.onCarryOverSkipped(payload as CarryOverSkippedEvent);
      break;
    default:
      console.warn(`[bridge] unhandled Unity event: ${eventName}`);
  }
}

// Installed once at module load so it exists before Unity boots and its first
// "ready" event fires. Re-assignment on hot reload is safe.
window.devvitBridge = { send: dispatch };
