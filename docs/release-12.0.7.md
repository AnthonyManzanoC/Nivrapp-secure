# Nivra 12.0.7

Android 87 · Windows x64 · Web

## Una burbuja para Nivra

La N se dibuja dentro de una burbuja de conversación con la punta doblada. La misma silueta identifica la app en la pantalla de inicio, la web, el acceso directo de Windows y los iconos de Android. En Cuenta → Apariencia puedes elegir Original, Esmeralda o Marfil. Android también puede aplicar los colores del sistema.

## Chats y llamadas

Esta versión incluye los cambios de 12.0.6. Cuando la conexión vuelve, la app vuelve a solicitar los mensajes que faltan. Al entrar por QR puedes traer el historial disponible de un equipo autorizado. Si usas varios dispositivos vinculados, cada uno puede recibir mensajes nuevos aunque el teléfono esté desconectado. Para recuperar mensajes anteriores conserva al menos una copia cifrada que puedas abrir con sus claves.

Abrir un chat nuevo desde el buscador lo muestra solo en tu lista hasta que la otra persona también lo abra o se confirme el primer mensaje o la primera llamada. Las llamadas vuelven a negociar la conexión cuando el permiso del micrófono tarda. TURN sigue desactivado y algunas redes pueden impedir una llamada directa.

## Instalación y servicios

- En Android instala el APK firmado sobre la versión anterior. El sufijo histórico -debug.apk se conserva para las actualizaciones. En Windows x64 tienes el instalador y la versión portátil. El instalador de Windows carece de firma Authenticode.
- Para activar los cambios de privacidad en el servidor, respalda PostgreSQL y despliega el mismo commit en las dos API. Si todavía no se aplicó, la migración automática 20261230010000_DirectFirstContact añade una columna y conserva los chats anteriores.
- Consulta el [manual de Nivra 12](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.7/docs/manual-nivra-12.md) para revisar la recuperación del historial y las pruebas de aceptación.
