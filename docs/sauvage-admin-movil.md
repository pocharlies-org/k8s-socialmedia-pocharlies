# Guion de prueba de usabilidad en móvil (S6, INFRA-2504)

La prueba la hace `bot:qa-movil` como una persona con un móvil. No la hacen Dani ni Luca.

## Qué se abre

- Dirección: <https://artifacts.e-dani.com/sauvage-admin-copia-2c1b89fc> (caduca el 16 de enero de 2027; es privada y se comparte desde `/<nombre>/admin`).
- Es una **copia estática** de la web de administración con **datos inventados** (Luis Ejemplo, Ana Ejemplo, Marta Ejemplo, Pablo Ejemplo). No es producción: no pide Telegram ni contraseña, no lee ni escribe en la base de datos y ningún botón envía mensajes ni expulsa a nadie. Se abre directamente en el navegador del móvil, en vertical.
- Se recorre tocando los botones y el menú de la web, como lo haría un admin. El guion no dice en qué página está cada cosa.

## Tareas (en este orden, sin ayuda)

1. **Avisar a alguien.** Avisa a Luis Ejemplo de que le falta la foto.
2. **Decir que Luis Ejemplo se queda.** Dile al sistema que Luis Ejemplo se queda.
3. **Averiguar quién echó a una persona y por qué.** Mira quién echó a Pablo Ejemplo y por qué motivo.
4. **Dejar volver a alguien.** Deja volver a Ana Ejemplo.
5. **Ver qué problemas hubo ayer.** Mira qué problemas se detectaron ayer.

Después de cada tarea, vuelve a empezar por la pantalla de inicio (el menú o el botón de volver).

## Qué apuntar

Por cada tarea:

- Si la completó **sin ayuda** (sí / no). Si no, en qué paso se atascó y qué esperaba encontrar.
- **Tiempo** aproximado (segundos) y número de toques.
- **Dónde dudó**: textos que no entendió, botones que no encontró, avisos que le confundieron.
- Si **confiaría** en lo que hizo (sí / no) y por qué.

Al final, tres frases: lo más claro, lo más confuso y lo que cambiarías.

## Dónde se entrega

El resultado va como comentario en INFRA-2504 (Jira) o en el hilo del coordinador: una línea por tarea con los cuatro puntos y las tres frases finales. Sin capturas obligatorias.
