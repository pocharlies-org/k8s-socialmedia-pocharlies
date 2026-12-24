/**
 * Entorno comun de la pasada, la moderacion y el informe: un solo sitio para el
 * grupo, las dos cuentas del conector y LiteLLM. Cada entrada valida lo que
 * necesita.
 */
export function configComun(env: NodeJS.ProcessEnv) {
  return {
    group: env.SAUVAGE_GROUP_ID ?? '-1003365295248',
    account: env.SAUVAGE_ACCOUNT ?? 'professional',
    connectorProUrl:
      env.SAUVAGE_CONNECTOR_PRO_URL ??
      'http://telegram-connector-professional.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    /** Cuenta personal: respaldo de las fotos que el bot no ve e informe al grupo. */
    connectorPersonalUrl:
      env.SAUVAGE_CONNECTOR_PERSONAL_URL ??
      'http://telegram-connector.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    connectorSecret: env.CONNECTOR_SHARED_SECRET ?? '',
    litellmUrl:
      env.LITELLM_CHAT_COMPLETIONS_URL ??
      'http://litellm.litellm.svc.cluster.local:4000/v1/chat/completions',
    litellmKey: env.OPENAI_API_KEY ?? '',
    visionModel: env.SAUVAGE_VISION_MODEL ?? 'local-flash-uncensored',
  };
}
