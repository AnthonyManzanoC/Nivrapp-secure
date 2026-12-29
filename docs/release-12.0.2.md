# Nivra 12.0.2

28 de diciembre de 2026 · Android 82 · Windows x64 · Web

## Perfil y navegación

- Si todavía no elegiste un nombre, el perfil muestra el alias una sola vez. Si añades un nombre diferente, verás ambos.
- La barra inferior mueve el indicador al tocar o deslizar. La foto de la cuenta queda alineada con los demás iconos y la animación respeta la preferencia de movimiento reducido.
- Durante el deslizamiento, las vistas previas conservan el color y el contorno de los iconos. Se eliminó la franja de desplazamiento en los paneles móviles.

## Chats privados y grupos

- La consulta de un envío ya confirmado deja libre el procesamiento de otros chats mientras espera la respuesta. Se comprueba la cuenta y el equipo que originaron el envío.
- En grupos se consulta una vez por envío el estado local de los equipos conocidos y se comprueban en lotes las identidades de los participantes. Se mantiene la consulta de llaves actualizadas.

## Actualización

Conserva la sesión que contiene los mensajes si todavía falta una copia en otro equipo. Actualiza los clientes y las dos API. Esta versión no añade migraciones y mantiene TURN desactivado.

El APK firmado conserva el nombre histórico terminado en `-debug.apk` con depuración desactivada. El instalador de Windows no tiene firma Authenticode. Verifica las sumas SHA-256 antes de instalar.

[Manual y pruebas de Nivra](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.2/docs/manual-nivra-12.md)
