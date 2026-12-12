# Nivra 10.2.2

Android build 66 y Windows x64. Los instaladores contienen los mismos recursos web.

- En un chat abierto, los mensajes nuevos quedan a la vista cuando estás al final. Si estás leyendo mensajes anteriores, el chat conserva tu posición y te permite reintentar la carga.
- La cola cifrada conserva la confirmación de envío si se corta la conexión mientras llega la respuesta. Al recuperar la conexión, el historial puede continuar desde el último punto confirmado.
- Android conserva el registro de notificaciones más reciente. Las llamadas que llegan tarde respetan la hora original de vencimiento y el aviso se cierra si la llamada falla o expira.
- En Windows se mantienen los ajustes de apariencia al abrir Nivra. El instalador y el ZIP portable incluyen el cliente 10.2.2.

Los avisos en segundo plano requieren permiso de notificaciones y que el sistema permita la entrega. Si usas **Forzar detención**, vuelve a abrir Nivra para reactivar la recepción.

## Llamadas y juegos

- En las llamadas directas se conservan los candidatos de la nueva conexión aunque lleguen antes que la oferta. La reconexión responde cuando uno de los dos dispositivos pierde la ruta de audio o video.
- Las llamadas grupales esperan la confirmación de cifrado antes de publicar los medios. Si se deniega el micrófono, puedes entrar a escuchar. Los videos se recuperan al reconectar la sala.
- El catálogo suma **Islas de luz** y **Cruce de ecos**, para un total de 10 juegos. Puedes minimizar el tablero sin perder la partida. Las respuestas simultáneas se registran y la partida espera si se desconecta quien coordina el juego.

## API para despliegue manual

La API pasa a .NET 10 LTS. Los mensajes pendientes se entregan en lotes de hasta 100. PostgreSQL incorpora índices que ordenan la sincronización y el historial incluso cuando varios mensajes tienen la misma hora. La migración transaccional puede bloquear escrituras mientras construye los índices, según el tamaño de la tabla.

La instalación de los clientes conserva el protocolo de llamadas de 10.2.1. Los cambios de servidor entran en vigor cuando se despliega la API y se aplica la migración. Este lanzamiento publica los instaladores.

Pasaron 205 pruebas enfocadas de llamadas y juegos, 137 pruebas de llamadas de la API y 82 pruebas JVM de Android. La entrega real de avisos y llamadas depende también del teléfono, la red y los proveedores configurados.
