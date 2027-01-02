# Guion de prueba de usabilidad en móvil (S6, INFRA-2504)

La prueba la hace `bot:qa-movil` como una persona con un móvil. No la hacen Dani ni Luca.

## Qué se abre

- Se abre la copia que pasa el coordinador: el fichero `sauvage-admin-copia.html` (en este host) o, si se comparte desde el panel, la dirección <https://artifacts.e-dani.com/sauvage-admin-copia-8e343894> (privada, caduca el 16 de enero de 2027). Como fichero se abre en el navegador del móvil sin instalar nada, sin Telegram y sin contraseña.
- Es una **copia estática** de la web de administración con **datos inventados** (Luis Ejemplo, Ana Ejemplo, Marta Ejemplo, Pablo Ejemplo). No es producción: no lee ni escribe en la base de datos y ningún botón envía mensajes ni expulsa a nadie. Se usa en vertical.
- Se recorre tocando los botones y el menú, como lo haría un admin. El guion no dice en qué página está cada cosa.
- **La copia no guarda nada: cada tarea empieza de cero.** Después de cada tarea, vuelve a la pantalla de inicio.

## Tareas (en este orden, sin ayuda)

1. A Luis Ejemplo no se le ve la cara en la foto. Pídele que la cambie.
2. Has hablado con Luis Ejemplo y te parece bien como está. Haz que no vuelva a salir por eso.
3. Te preguntan por qué Pablo Ejemplo ya no está en los grupos. Averígualo.
4. Ana Ejemplo quiere entrar otra vez en Sauvage Club y te parece bien. Arréglalo.
5. Entérate de si ayer pasó algo malo en los grupos.

## Qué apuntar

Por cada tarea:

- Si la completó **sin ayuda** (sí / no). Si no, en qué paso se atascó y qué esperaba encontrar.
- **Tiempo** aproximado (segundos) y número de toques.
- **Dónde dudó**: textos que no entendió, botones que no encontró, avisos que le confundieron.
- Si **confiaría** en lo que hizo (sí / no) y por qué.

Al final, tres frases: lo más claro, lo más confuso y lo que cambiarías.

## Para quien evalúa (no leer antes de empezar)

Qué cuenta como tarea hecha:

1. Aviso enviado a Luis Ejemplo, con el texto del aviso delante.
2. Luis Ejemplo marcado como «se queda» (deja de salir en el repaso).
3. Quién lo echó en los dos grupos (Luca en Verificados, Dani en Sauvage Club) y el motivo («No se presentó al entrar»).
4. Bloqueo quitado a Ana Ejemplo y, en la pantalla de resultado, el enlace de un solo uso.
5. El problema claro (publicidad de otro local) y el dudoso (posible broma entre amigos), con la línea de IA.

## Dónde se entrega

El resultado va como comentario en INFRA-2504 (Jira) o en el hilo del coordinador: una línea por tarea con los cuatro puntos y las tres frases finales. Sin capturas obligatorias.
