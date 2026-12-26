# Nivra 11.0.8

26 de diciembre de 2026 · Android 78 · Windows x64 · Web

## Primer mensaje y dispositivos vinculados

- Cuando un equipo ya está listo y otro sigue preparando su identidad, el emisor da hasta 2,5 segundos a los equipos pendientes para responder y vuelve a comprobar el directorio antes de cerrar el primer envío. Una pestaña conectada y desbloqueada puede responder en segundo plano. El aviso de disponibilidad por sí solo nunca autoriza una llave.
- Cada equipo incluido recibe su propia copia cifrada. La PC puede abrirla con el teléfono apagado. Si un equipo sigue sin responder, los equipos disponibles pueden continuar. La entrega posterior al equipo ausente requiere una copia recuperable.
- La aplicación vuelve a intentar la apertura local de mensajes pendientes en lotes y busca las copias por identificador en el historial cifrado de la cuenta, incluso si ya pasó por esa parte del historial. Comprueba la autorización actual, respeta las eliminaciones y la caducidad, y excluye los mensajes de una sola visualización del archivo.
- Una respuesta antigua de la lista ya no debe ocultar un chat recién creado ni volver a mostrar un grupo del que se salió. Si ya hay un mensaje pendiente, la conversación indica qué se está comprobando y ofrece un reintento. Los chats sin mensajes pendientes dejan de mostrar la advertencia general de otras conversaciones.

## Avisos y llamadas

- Tras reiniciar Android o actualizar la aplicación, una tarea con acceso a la red vuelve a comprobar el registro de avisos de las sesiones guardadas. Si el usuario salió, la tarea termina sin renovarlas. En la web se comprueba si la suscripción ha vencido y se atienden los avisos de rotación del navegador.
- Si cambia la red durante un intento de reconexión directa que falla, se vuelve a intentar por la ruta nueva. En una sala cifrada interrumpida, el cliente comprueba durante un máximo de 30 segundos si vuelve la conexión y si esa sesión conserva la llamada. Las expulsiones y los cierres se respetan.
- TURN permanece desactivado. Una red que bloquee la conexión directa puede impedirla. Los avisos requieren una sesión vigente, permiso, conectividad y un proveedor operativo. Android puede restringirlos después de forzar la detención.

## Comprobaciones

- Pasaron 2.055 pruebas de Angular en Chrome, 102 de Android, 112 del cliente y sus utilidades en Node y 9 del módulo de cifrado. Se comprobaron también los permisos de las API, los bloqueos, los cambios de cuenta y las sesiones revocadas.
- Se probó el primer mensaje con tres clientes de prueba y cifrado real. La PC abrió su copia después de desconectar el teléfono. La prueba de interoperabilidad con .NET y PostgreSQL completó ocho intercambios cifrados. El servidor procesó 480 solicitudes para 240 mensajes de prueba sin pérdidas ni duplicados. Hubo 32 consultas concurrentes por lotes sobre 4.098 registros con igual fecha, sin errores.
- En Chrome local se comprobó el audio y vídeo bidireccional tras reiniciar ICE y la recepción de las pistas cifradas de tres participantes en LiveKit, sin TURN. Se usaron medios sintéticos. En cinco aperturas locales sin caché, la mediana del primer contenido visible fue de 952 ms a 390 píxeles y 956 ms a 1.440 píxeles. Persisten advertencias de tamaño en el paquete inicial y algunas hojas de estilo.
- Las pruebas simularon seis días de inactividad en el servidor. Quedan sin verificar la entrega real durante varios días en un teléfono físico y las llamadas entre operadores distintos.

## Instalación

Actualiza los clientes, la web y las dos API desde esta versión. Se mantiene el protocolo de llamadas 2 sin migraciones nuevas. Los mensajes anteriores necesitan una copia cifrada válida o un dispositivo autorizado que aún pueda abrirlos. El APK de producción firmado conserva el nombre histórico terminado en `-debug.apk` con la depuración desactivada. El instalador de Windows carece de firma Authenticode.
