# Nivra 11.0.9

26 de diciembre de 2026 · Android 79 · Windows x64 · Web

## Conversaciones abiertas en varios equipos

Una sesión que ya tiene conversaciones guardadas consulta los mensajes cifrados al mismo tiempo que actualiza la lista. Puede recibir mensajes aunque la lista tarde en cargar. Al iniciar una cuenta existente, el cliente comprueba el historial pendiente aunque el canal en tiempo real todavía esté conectando. Si hay más de ocho páginas pendientes, sigue en tandas de hasta ocho páginas, con pausas de 2,5 segundos mientras la aplicación esté visible, desbloqueada y en línea. Una cuenta nueva sin historial se salta esa recuperación inicial.

Los mensajes nuevos que incluyen la copia cifrada de un equipo autorizado se abren allí aunque el teléfono esté desconectado. Si falta la copia de un mensaje antiguo, hace falta una copia recuperable en el historial cifrado o un equipo autorizado que aún pueda abrirlo. Se mantienen las reglas de acceso, caducidad y visualización única.

## Avisos de mensajes y llamadas

- Android conserva las renovaciones pendientes de una segunda cuenta incluso si ya está registrando la primera. Si cambia la suscripción del navegador mientras se confirma la anterior, la web vuelve a comprobar la dirección vigente.
- Si una sesión ya recibió el aviso mientras otra renovaba su registro, el servidor puede retomar el envío pendiente sin repetirlo en las sesiones confirmadas. Al registrarse una dirección nueva, adelanta los reintentos de esa cuenta para mensajes y llamadas aún vigentes.
- Se omiten avisos de mensajes leídos desde otro equipo aunque el usuario tenga desactivado el visto público. El servidor consulta los datos de entrega sin cargar todos los paquetes cifrados de un grupo por cada participante.
- Las llamadas antiguas se cierran y se limpian en tareas separadas del envío de nuevas invitaciones. La web retira avisos de llamadas vencidas al reactivarse y evita responder una invitación caducada.

## Pruebas

- En el laboratorio local con PostgreSQL, SignalR y cifrado real, cuatro clientes de prueba intercambiaron 19 mensajes en una conversación existente. Se probaron envíos de texto y PNG en ambos sentidos con el teléfono desconectado, una interrupción de la web, una respuesta en directo antes de recuperar el intervalo y un reintento con el mismo identificador. Cada cliente recuperó el contenido esperado sin duplicados.
- Pasaron 2.060 pruebas del cliente en Chrome, 104 de Android en la JVM, 100 de Node y 9 del módulo de cifrado. Se verificaron ocho intercambios de cifrado híbrido con la API, la renovación de avisos tras seis días simulados y 480 solicitudes para 240 mensajes sin pérdidas ni duplicados.
- Se comprobó audio y vídeo bidireccional después de reiniciar ICE y la recepción de 12 pistas cifradas con tres clientes de LiveKit en local. Se usaron medios sintéticos.

## Actualización

Desplegar las dos API con esta versión para aplicar los cambios del servidor. No se agregan migraciones. Se mantiene el protocolo de llamadas 2 y TURN sigue desactivado. El APK firmado de producción conserva el nombre histórico que termina en `-debug.apk` y tiene la depuración desactivada. El instalador de Windows no tiene firma Authenticode.

La entrega tras días de inactividad depende del permiso de avisos, la sesión vigente, el proveedor y la disponibilidad de los servicios. Las pruebas de inactividad son simuladas. No se comprobó un teléfono físico durante varios días ni una llamada entre operadores distintos. Una red restrictiva puede impedir una conexión directa sin TURN.
