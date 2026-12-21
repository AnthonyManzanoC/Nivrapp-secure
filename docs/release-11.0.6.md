# Nivra 11.0.6 · 21 de diciembre de 2026

Esta versión mejora la recuperación de los chats al volver a abrir Nivra o cambiar de red. También actualiza los dispositivos vinculados y los avisos de llamadas y mensajes. Android usa la compilación 76.

## Mensajes y dispositivos

- Al recuperar la conexión, Nivra comprueba que el canal en tiempo real responda. Si había una descarga iniciada antes del corte, hace una revisión adicional para recoger los cambios que faltaban.
- Si un cambio de lectura llega antes que su conversación, se conserva la revisión más reciente de esa cuenta. Un recordatorio antiguo ya no debe volver a encender el punto verde. En el menú del chat puedes marcarlo como leído o no leído. El recordatorio es privado y las confirmaciones de lectura para el contacto se configuran en Cuenta → Privacidad.
- Los mensajes y fotos guardados mientras se descarga el historial pasan a la copia cifrada en el mismo ciclo. La sincronización requiere una sesión autorizada, conectada y desbloqueada. Una cuenta nueva sin mensajes anteriores empieza sin importar historial. Los mensajes antiguos requieren un origen que conserve el contenido y las llaves o una copia cifrada recuperable.
- En Cuenta, una respuesta anterior a la revocación de un dispositivo se descarta. Al reconectar se revisa la lista de equipos. Los contactos activos autorizados reciben un aviso para actualizar las llaves públicas, sin identificadores de hardware ni órdenes de borrado.
- La comprobación de identidad revisa las llaves al recuperar la conexión o al cambiar los dispositivos. Si hay una comparación en curso, puedes conservar el código y comprobarlo contra las llaves actuales o actualizar el QR. Un cambio de identidad sin validar sigue requiriendo revisión.
- Durante un reintento se desactivan las acciones duplicadas de ese mensaje. Puedes escribir y enviar otro mientras termina. Los avisos de la cola ocupan menos espacio y distinguen el mensaje afectado del motivo.

## Inicio, avisos y llamadas

- La entrada web pública aplaza la descarga de mensajería y de las funciones de acceso por teléfono hasta que se necesitan. En Android y Windows se inician de inmediato los manejadores de llamadas y avisos. El registro de notificaciones no bloquea la sincronización.
- Si Firebase indica que descartó notificaciones pendientes, Android solicita una revisión de su registro incluso con la interfaz cerrada. La API puede renovar una credencial de Firebase rechazada y reintentar una vez sin desvincular el teléfono.
- Las llamadas directas pueden repetir una consulta de conexión interrumpida sin iniciar una segunda llamada. Se descartan las respuestas tardías al colgar o pasar a grupo. En grupo, una interrupción temporal permite un reintento con la misma sala, sesión y permisos. Se respetan la cámara y el micrófono elegidos.
- TURN permanece desactivado. Las redes restrictivas pueden impedir la comunicación directa. Un teléfono sin conexión, con detención forzada, con avisos deshabilitados o con restricciones de batería puede no recibirlos a tiempo.

## Pruebas locales

- Pasaron 2.019 pruebas en Chrome, 98 de Android en la JVM, 109 de Node, 9 de interoperabilidad de cifrado y 31 escenarios del verificador de servidores. Las pruebas locales de API incluyeron 50 de seguridad HTTP, 137 de llamadas, 53 de avisos y 58 de historial.
- El recorrido de diseño generó 124 capturas de móvil y escritorio. Incluyó navegación por gestos, privacidad del mensaje, envíos programados y regreso a una llamada. El verificador de publicación comprobó el certificado Android, los archivos de los clientes y la versión de cada paquete.
- En PostgreSQL se probaron el acceso de varios dispositivos, la recuperación de identidad e historial, los bloqueos y la revocación con SignalR. Se ensayaron avisos a una sesión vigente con seis días de inactividad simulada. El intercambio híbrido con la API completó ocho turnos cifrados.
- Con 16 solicitudes simultáneas se procesaron 480 envíos y reintentos de 240 mensajes en 3,91 segundos, sin pérdidas ni duplicados. Con 4.098 sobres de la misma fecha, la mediana de 15 consultas fue 14,9 ms. Las 32 lecturas adicionales con ocho simultáneas terminaron sin errores. Estas cifras corresponden al entorno local.
- La prueba grupal conectó tres clientes en Chrome mediante un servidor local sin TURN. Cada cliente recibió audio y vídeo cifrados de los otros dos. En una prueba directa entre dos conexiones WebRTC de Chrome, siguieron llegando paquetes de audio y fotogramas en ambas direcciones después de reiniciar ICE, sin servidor de retransmisión.
- El paquete inicial de la web bajó de 2,82 a 2,02 MB. La descarga comprimida estimada bajó de 577 a 400 kB. El paquete inicial supera el objetivo de 2 MB por 16,84 kB. También quedan avisos de tamaño en los estilos de Cuenta, Llamadas, Chats y Conversación.
- En cinco aperturas locales sin caché por tamaño, la mediana hasta mostrar el primer contenido pasó de 988 a 948 ms a 390 píxeles y de 1.012 a 952 ms a 1.440 píxeles. Se probó la entrada pública, el acceso y la recuperación en los dos temas.

## Instalación

Antes de publicar se consultaron las dos API en 11.0.5. Una tardó 43,68 segundos en la primera respuesta y la otra superó 90 segundos. En el segundo intento respondieron en 0,38 y 5,49 segundos. Ambas informaron que los avisos estaban configurados y TURN estaba desactivado. Para atender llamadas y enviar avisos a tiempo hace falta mantener disponible al menos una API con su procesamiento de notificaciones. Si ambas se suspenden, la invitación puede vencer durante el arranque.

Actualiza los clientes, la web y las dos API. El protocolo de llamadas se mantiene y esta versión no añade migraciones de base de datos. El APK de producción conserva el nombre histórico terminado en `-debug.apk`. Windows incluye instalador y ZIP para x64. El instalador de Windows carece de firma Authenticode.

Las pruebas usaron datos de laboratorio. Quedan por validar el reposo prolongado en teléfonos físicos, las llamadas entre operadores y el cambio entre wifi y datos móviles. Las comprobaciones funcionales de cifrado no sustituyen una auditoría independiente.
