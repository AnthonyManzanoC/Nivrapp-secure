# Nivra 12.0.3

29 de diciembre de 2026 · Android 83 · Windows x64 · Web

## Conexión y mensajes

- Si el inicio de sesión o el registro tarda más de cinco segundos, Nivra indica que sigue en curso. No necesitas repetir la solicitud.
- Al volver a la app o restaurar una pestaña, Nivra comprueba la conexión. Si el teléfono vuelve a cambiar de red enseguida, conserva la última señal y comprueba la sesión activa antes de reconectar.
- Si se pierde la confirmación de un texto y el servidor pide una pausa, Nivra vuelve a comprobar el identificador del envío antes de repetirlo. Un mensaje bloqueado no se reenvía automáticamente.

## Llamadas y avisos

- Si una interrupción breve impide obtener el acceso a una sala, el cliente vuelve a solicitarlo una vez dentro del plazo original. Respeta las denegaciones y comprueba que la llamada y la sesión sigan activas.
- Una reconexión de llamada directa que llega tarde ya no interfiere al pasar a una llamada grupal.
- Para cuentas con más de cuatro destinos, el servidor comprueba entre lotes si ya se leyó el mensaje o se contestó la llamada. Los envíos que ya recibió un proveedor pueden seguir llegando.

## Instalación

Actualiza los clientes y despliega las API desde la rama principal para aplicar la comprobación de avisos. No hay migraciones nuevas. TURN sigue desactivado. Las redes restrictivas pueden impedir una llamada directa.

El APK firmado conserva el nombre histórico terminado en `-debug.apk` con depuración desactivada. El instalador de Windows carece de firma Authenticode. Compara las sumas SHA-256 con las de esta publicación.

[Manual de Nivra y resultados de pruebas](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/main/docs/manual-nivra-12.md)
