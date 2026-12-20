# Nivra 11.0.5 · 20 de diciembre de 2026

La actualización mejora las llamadas cuando cambia la red, una API tarda en responder o Android interrumpe el audio. También corrige un fallo que podía separar en dos salas a personas de la misma llamada grupal. Android usa la compilación 75.

## Qué cambia en las llamadas

- **Al iniciar o contestar** se espera la comprobación del servidor cuando hay un respaldo autorizado. Si la lectura de la configuración de conexión, la sala o las señales se demora, se puede consultar el respaldo verificado. La app evita repetir una petición de inicio o de toma de la llamada cuyo resultado se desconoce.
- **Durante una llamada directa**, las señales recibidas al mismo tiempo por el canal en vivo y por recuperación se procesan una sola vez. Un error temporal al aplicar una oferta permite recuperarla después. Sin conexión se conservan los intentos de reconexión. Al volver a estar en línea se revisan las señales pendientes.
- **En grupo**, las dos rutas de acceso entregan credenciales para la misma sala y prohíben almacenarlas en caché. Las señales de una sesión sustituida se filtran antes de limitar la respuesta. Las rutas de llamada comprueban la vigencia de la sesión y la pertenencia al grupo. El cliente evita reemplazar una sala que ya se recuperó y reduce el consumo de cámara y pantalla al entrar con ahorro de datos o red lenta.
- **En Android**, las interrupciones de audio respetan la ruta elegida. Si el sistema rechaza activar la cámara, la app conserva la referencia necesaria para cerrar el servicio y liberar los recursos.
- **En pantalla**, el aviso de reconexión mantiene visible la acción de reintentar en pantallas pequeñas. La galería aprovecha mejor el espacio al ocultar los controles. Las invitaciones se deshabilitan si se pierde la conexión o si la persona ya entró.

## Cómo se usa Nivra

| Sección | Funcionamiento |
| --- | --- |
| Acceso y guía | La guía inicial permite ir a los chats en cualquier momento. Se vuelve desde Cuenta → Guía de Nivra. Cada dispositivo guarda el progreso de la guía por cuenta. |
| Cuenta y dispositivos | Cada sesión está vinculada a un dispositivo. Desde Cuenta se administran la identidad, la privacidad, las sesiones y la recuperación. Una sesión revocada pierde el acceso. |
| Contactos y buscador | En Chats se buscan conversaciones, alias e ID. Para una cuenta privada puede hacer falta el ID exacto o una invitación. El bloqueo se aplica por cuenta, también a las llamadas. |
| Mensajes y adjuntos | La app cifra los envíos y conserva pendientes en la cola local protegida. Los reintentos y textos programados necesitan una sesión abierta, desbloqueada y conectada. Las fotos admiten pie de foto y visor. Los mensajes de una sola vista tienen reglas propias. |
| Punto verde y visto | El menú del chat permite marcar leído o no leído. Marcar como no leído crea un recordatorio privado que se sincroniza con las demás sesiones. Marcar como leído desde el menú conserva el contenido de una sola vista y no envía por sí solo un visto público. Las confirmaciones para el contacto se controlan en Privacidad. |
| Historial | SignalR comunica cambios en vivo y la app recupera novedades tras un corte. Una cuenta nueva empieza sin historial. Para recuperar mensajes anteriores en otro equipo se necesita una copia válida o un origen autorizado que conserve las claves y el contenido. Recuperar la identidad por sí sola no recupera los mensajes. |
| Privacidad del mensaje | Predeterminado usa Cuenta → Privacidad → Caducidad de mensajes nuevos. Una duración explícita se aplica al mensaje. Si falta el ajuste se indica que está pendiente de sincronizar. El modo seguro o la política de otro participante pueden restringir las capturas en equipos compatibles. |
| Grupos, comunidades y difusión | Las comunidades organizan grupos, solicitudes y permisos por rol. Una difusión entrega mensajes por chats privados. El chat propio sirve para notas. |
| Mundo e historias | Se publican texto y archivos con audiencia seleccionada. Conviene revisar quién puede verlos antes de publicar. |
| Bóveda e incógnito | La bóveda oculta el contenido al bloquearse. Las salas respetan las reglas de caducidad y salida. En incógnito ambas personas deben estar presentes y la sesión se cierra al salir o desconectarse. |
| Llamadas y juegos | La voz y el video directos usan WebRTC. En grupo, LiveKit distribuye los flujos cifrados por participante. El menú Más permite invitar y abrir juegos. Compartir pantalla, las salidas de audio y la traducción dependen de los permisos y de la plataforma. |
| Avisos | Cuenta → Notificaciones → Comprueba tus notificaciones muestra el estado de permisos, registro y conexión. Android usa Firebase y la web usa Web Push. En Windows, cerrar la ventana deja Nivra en el área de notificación. Elegir Salir de Nivra cierra el proceso. |

## Qué se comprobó

- Pasaron **1.989 pruebas en Chrome**, **96 de Android en la JVM**, **109 de Node**, **9 de interoperabilidad criptográfica** y **31 escenarios del verificador de servidores**. Las doce suites locales de API sumaron **626 comprobaciones**, incluidas 137 de llamadas, 58 de historial y 50 de seguridad HTTP.
- En Chrome, dos conexiones WebRTC reales pasaron de voz a video desde cada extremo y renovaron sus credenciales ICE. Se verificó que siguieran aumentando los paquetes de audio y los fotogramas decodificados en ambas direcciones sin retransmisión TURN.
- Con LiveKit local y TURN apagado, tres clientes de Chrome recibieron seis pistas de audio y seis de video cifradas. Se usaron medios sintéticos, el proveedor de claves y el trabajador de cifrado de Nivra. Las claves de prueba se proporcionaron localmente. La prueba de medios se puede repetir con `node tools/check-group-media.cjs <ruta-livekit-server> <ruta-chrome>` desde la raíz del proyecto.
- En PostgreSQL y SignalR se verificaron las lecturas en dos sesiones, el recordatorio privado de no leído, los permisos de grupo, la sustitución de sesión, el rechazo de una invitación vencida y ocho intercambios cifrados entre cliente y API con claves híbridas ML-KEM. Se probó el envío a dispositivos tras seis días sin actividad con un proveedor de notificaciones simulado.
- En una base aislada, 480 solicitudes HTTP con hasta 16 simultáneas dejaron 240 mensajes únicos en 4,01 segundos, sin pérdidas ni duplicados. Con 4.098 sobres cifrados de igual marca temporal, la mediana de 15 consultas fue de 16,6 ms. Otras 32 lecturas con ocho simultáneas terminaron sin errores. Estas cifras miden el equipo local.

- El recorrido de diseño generó 124 capturas de móvil y escritorio e incluyó una comprobación de que el aviso de reintentar deja libre el avatar. La entrada pública, el inicio de sesión y la recuperación se probaron en los temas claro y oscuro.
- En cinco cargas locales de producción sin caché por tamaño, la mediana hasta mostrar el primer contenido fue de **1,26 s** a 390 y 1.440 píxeles. El paquete inicial de 2,82 MB sigue por encima del objetivo de 2 MB. La estimación de transferencia comprimida es de 577 kB.

## Instalación y límites

- Actualiza los clientes, la web y las dos API para aplicar todos los cambios. El servicio mantiene el protocolo de llamadas 2. No hay nuevas migraciones respecto de 11.0.4.
- El APK de producción conserva el nombre histórico terminado en `-debug.apk`. Windows se distribuye como instalador y ZIP para x64. El instalador de Windows carece de firma Authenticode. El proyecto no incluye un instalador para iOS.
- TURN sigue desactivado en las API consultadas. Algunas combinaciones de datos móviles, wifi, cortafuegos y routers impiden la conexión directa. Una API pública tardó 42,6 segundos en responder en la primera consulta y la otra respondió en 0,57 segundos. Si ambos servidores están inactivos, una invitación puede vencer.
- No se usaron cuentas personales ni teléfonos físicos. Quedan por comprobar la entrega después de varios días con el teléfono bloqueado, el audio Bluetooth y el cambio entre wifi y datos de operadores reales. La detención forzada, los permisos y las restricciones de batería pueden impedir los avisos. Las pruebas funcionales de cifrado no sustituyen una auditoría independiente.
