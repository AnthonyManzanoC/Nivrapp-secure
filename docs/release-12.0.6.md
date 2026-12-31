# Nivra 12.0.6

Android 86 · Windows x64 · Web

## Chats y sesiones

- Abrir un chat directo desde el buscador deja la conversación en tu propia lista, sin guardar el contacto automáticamente. La otra persona lo verá cuando también lo abra o se confirme el primer mensaje o llamada. Este cambio requiere las API actualizadas. Los chats anteriores se conservan.
- Si un aviso llega antes que los datos del mensaje o se corta la conexión, Nivra vuelve a pedir solo los mensajes que faltan. Los reintentos respetan la cuenta, los bloqueos, los borrados y las confirmaciones de lectura.
- Al vincular un equipo, una transferencia autorizada puede completar datos de mensajes antiguos tras comprobarlos con la API. Las páginas recibidas se muestran sin volver a procesar todo el historial pendiente en cada lote.
- El acceso por QR genera el código al seleccionar la opción. Puedes elegir si deseas traer el historial disponible. Se evita cambiar de cuenta mientras se confirma la autorización.

## Llamadas

- Se corrigieron errores de la primera conexión después de abrir la app o aceptar permisos. Nivra vuelve a comprobar las claves del dispositivo que atendió y puede retomar la negociación cuando el micrófono tarda en estar disponible.
- TURN sigue desactivado. Algunas redes impiden establecer una llamada directa.

## Actualización

Instala sobre la versión anterior y conserva la sesión donde puedas leer los mensajes antiguos. Recuperar contenidos cifrados requiere una copia utilizable y sus claves. El APK de producción está firmado y conserva el sufijo histórico -debug.apk. El instalador de Windows carece de firma Authenticode.

Para las dos API, respalda PostgreSQL y despliega el mismo commit. La migración 20261230010000_DirectFirstContact añade una columna y conserva la visibilidad de los chats existentes.
