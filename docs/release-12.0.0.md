# Nivra 12.0.0

27 de diciembre de 2026 · Android 80 · Windows x64 · Web

## Llamadas de voz y video

Las llamadas directas y grupales tienen controles más amplios, un reloj de duración, indicadores del micrófono y una vista de participantes que permite fijar un video. Al minimizar, la barra de llamada permite volver sin tapar el cuadro de escritura. Se distingue entre espera, conexión y reconexión.

En la web y en Windows hay nuevos tonos de aviso, espera y conexión. Puedes silenciar una invitación sin rechazarla. En Android el canal de llamadas del sistema controla el timbre. También se puede silenciar con las teclas de volumen en la pantalla nativa. Las respuestas rápidas se reservan para conversaciones directas.

La invitación dura hasta 45 segundos desde su inicio. Los reintentos conservan ese límite. Una respuesta en otra sesión cancela el aviso pendiente. Se corrigieron carreras entre la apertura desde una notificación, el aviso en tiempo real y el permiso de cámara. Una sala activa puede seguir disponible después de que caduque la invitación.

## Historial entre dispositivos

Al reconectar, Nivra comprueba los mensajes pendientes aunque el resto del chat ya esté al día. Una copia legible tiene prioridad sobre un aviso antiguo guardado en caché. Una edición o reacción recuperada retira únicamente el aviso correspondiente y conserva el registro de entrega cifrado.

Si una copia antigua no se puede verificar, el resto de los mensajes puede seguir sincronizándose. Reintentar solicita la copia del mensaje elegido y respeta las restricciones de acceso, caducidad y contenido de una sola vista. La recuperación de contenido antiguo requiere una copia autorizada y las llaves correspondientes.

## Apariencia

El monograma de Nivra se estrena en tres acabados, Original, Esmeralda y Marfil. La selección se muestra en Apariencia. También se actualizaron los iconos del navegador, Windows, inicio de Android y el icono monocromático del sistema.

## Pruebas y alcance

Se verificaron las llamadas con medios sintéticos, la recuperación tras desconexiones y la persistencia cifrada con clientes de prueba. En una conversación existente, cuatro sesiones intercambiaron texto y fotos con el teléfono receptor desconectado. Las 38 entradas esperadas se recuperaron sin duplicados. En PostgreSQL local, 480 solicitudes de envío produjeron 240 mensajes únicos sin pérdidas. Estas pruebas no miden la capacidad de producción.

Los ensayos de inactividad usan sesiones simuladas. Los avisos dependen de la sesión, permisos, conectividad y servicios de entrega. Sin TURN algunas redes restrictivas pueden impedir la conexión directa. No se hizo una prueba de varios días en un teléfono físico ni una llamada entre operadores.

## Instalación

Actualizar las dos API al mismo commit para aplicar el vencimiento común y la identificación de avisos grupales. No hay migraciones nuevas. Se conserva el protocolo de llamadas 2 y TURN sigue desactivado.

El APK de producción firmado conserva el nombre histórico terminado en `-debug.apk` y tiene la depuración desactivada. El instalador de Windows no tiene firma Authenticode. Los archivos de la versión incluyen las sumas SHA-256.
