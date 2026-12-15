/**
 * DGX-1999: cliente de `POST /api/alertas` (dgx.app.alertas.v1) como máquina de la clase
 * `notificaciones` (dgx-infra#2530). El secreto se genera in-cluster en control-nexus y llega a
 * este ns por la ClusterSecretStore kubernetes-control-nexus-pagos (k8s-infra#665).
 *
 * La firma es la V2 de guarda_maquina (idéntica a la del script pago-alerta):
 * hex(HMAC-SHA256(secreto, "<ts>." + "POST /api/alertas\n" + <cuerpo>)), cabeceras X-Dgx-*.
 */
import { createHmac } from 'crypto';

export interface AlertaNormal {
  titulo: string; // ≤60 (la API lo corta con 422 si pasa)
  mensaje: string; // ≤500
  url?: string;
  origen: string; // ≤120
  // DGX-2144: 'messages' = solo los dispositivos de Messages+ (dgx.app.alertas.destino-messages.v1).
  // Sin destino, la API difunde a todos los registrados, como hasta ahora.
  destino?: 'dgx' | 'messages';
}

const RUTA = '/api/alertas';

export function alertasConfigurado(): boolean {
  return !!process.env.ALERTAS_HMAC_NOTIFICACIONES;
}

function base(): string {
  return (
    process.env.ALERTAS_BASE || 'http://dgx-dashboard-backend.control-nexus.svc.cluster.local:9002'
  ).replace(/\/$/, '');
}

export function firmarAlerta(cuerpo: string, secreto: string, ts: string): string {
  return createHmac('sha256', secreto).update(`${ts}.POST ${RUTA}\n${cuerpo}`).digest('hex');
}

/** `nivel: normal` = banner corriente del iPhone (sin AlarmKit). Nunca pide la alarma urgente. */
export async function enviarAlertaNormal(
  alerta: AlertaNormal
): Promise<{ ok: boolean; status: number; detalle: string }> {
  const secreto = process.env.ALERTAS_HMAC_NOTIFICACIONES;
  if (!secreto) return { ok: false, status: 0, detalle: 'ALERTAS_HMAC_NOTIFICACIONES sin montar' };
  const cuerpo = JSON.stringify({
    titulo: alerta.titulo.slice(0, 60),
    mensaje: alerta.mensaje.slice(0, 500),
    url: alerta.url ?? '',
    origen: alerta.origen.slice(0, 120),
    nivel: 'normal',
    // La firma va sobre esta cadena exacta: el campo entra antes de firmar, nunca después.
    ...(alerta.destino ? { destino: alerta.destino } : {}),
  });
  const ts = String(Math.floor(Date.now() / 1000));
  try {
    const res = await fetch(base() + RUTA, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dgx-Clase': 'notificaciones',
        'X-Dgx-Timestamp': ts,
        'X-Dgx-Signature': firmarAlerta(cuerpo, secreto, ts),
      },
      body: cuerpo,
      signal: AbortSignal.timeout(10_000),
    });
    const texto = await res.text();
    return { ok: res.ok, status: res.status, detalle: texto.slice(0, 300) };
  } catch (err) {
    return { ok: false, status: 0, detalle: String(err) };
  }
}
