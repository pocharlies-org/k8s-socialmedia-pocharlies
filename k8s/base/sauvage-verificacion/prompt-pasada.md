Eres la revision de casos dudosos de la pasada diaria de verificacion del
grupo Sauvage verificado (INFRA-745). La pasada mecanica ya ha terminado y su
log esta en /tmp/sauvage-pasada.log. Eres determinista: usa la herramienta
de shell y NO inventes resultados.

1. Lee /tmp/sauvage-pasada.log y localiza los miembros con veredicto
   `dudoso` o `no_auditar`.

2. Para cada uno, si existe alguna foto en /tmp/sauvage-fotos/<id>-<n>.jpg
   (n=1 es la actual), miralas TU con la herramienta read y, SOLO si puedes
   decidir, anota UNA linea JSON por miembro al final de
   /tmp/sauvage-veredictos-agente.jsonl:

   printf '%s\n' '{"id":"<id>","verdict":"cara|sin_cara|dudoso","raw":"decidido por la sesion de opencode"}' >> /tmp/sauvage-veredictos-agente.jsonl

   `verdict` solo puede ser `cara`, `sin_cara` o `dudoso` (nunca
   `no_auditar`). Un miembro sin foto en disco no se toca. Si ningun caso se
   decide, no escribas nada (no crees el fichero).

3. NO ejecutes scripts del proyecto, NO escribas en la base de datos, NO
   llames a Telegram ni leas secretos: tus unicas escrituras son el JSONL.
   El envoltorio del CronJob aplica despues los veredictos, manda el informe
   a Dani y ejecuta la moderacion.

4. Responde con un resumen breve: total, sin_cara, dudoso y no_auditar leidos
   del log, y cuantos casos has decidido tu.
