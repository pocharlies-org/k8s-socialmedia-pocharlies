// INFRA-1662: el livenessProbe de k8s apunta a /api/v1/health, que el middleware de acceso
// cortaba siempre con {status:'alive'}: en la caída del 01-12 (stream:error 503 de WhatsApp
// durante 12 h) el pod nunca se reinició. El health anónimo pregunta aquí y, tras la gracia,
// devuelve 503 para que kubelet reinicie (la sesión sobrevive en el PVC y reconecta al arrancar).
export interface StreamState {
  ready: boolean;
  lastState: string | null;
  lastDisconnectedAt: Date | null;
}

export function streamLivenessOk(state: StreamState, graceMs: number, now = Date.now()): boolean {
  if (state.ready) return true;
  // QR pendiente o sesión cerrada por logout: un reinicio no lo arregla (hace falta un humano).
  if (state.lastState === 'QR' || state.lastState === 'LOGGED_OUT') return true;
  // Nunca llegó a conectar en este proceso: arranque en curso, sin señal de caída.
  if (!state.lastDisconnectedAt) return true;
  return now - state.lastDisconnectedAt.getTime() < graceMs;
}
