# Nivra 11.0.7

25 de diciembre de 2026 · Android 77 · Windows x64 · Web

## Mensajes e historial

- Si el servidor confirma un envío mientras se abre la cola cifrada, el equipo conserva el identificador y descarta el reintento al restaurar la cola. Solo acepta confirmaciones de la misma cuenta, dispositivo, conversación y mensaje. Los reintentos respetan la espera indicada por el servidor. Un cambio de identidad sin verificar sigue requiriendo revisión.
- Los mensajes y las fotos recientes tienen prioridad sobre la revisión de archivos antiguos. La recuperación continúa en lotes mientras la sesión está conectada y desbloqueada. El historial de cada dispositivo autorizado tiene un límite independiente del inicio de sesión. Siguen vigentes los límites globales.
- Los avisos de entrega y lectura se combinan con las copias locales. Una respuesta atrasada no debe deshacer un visto, restaurar un archivo de una sola visualización ni reemplazar una edición. La copia del propio remitente en otro equipo no cuenta como lectura del destinatario.
- El historial anterior necesita una copia cifrada recuperable o un dispositivo autorizado que conserve el contenido y las llaves correspondientes. No se pueden recuperar mensajes caducados o sin llaves a partir de esta actualización.

## Llamadas, salas y comunidades

- Una invitación atrasada se descarta si la llamada terminó, se rechazó o se atendió en otra sesión. La recuperación distingue entre una notificación antigua y la decisión de volver a una llamada grupal que sigue activa.
- Al cerrar una sala o perder la conexión se invalidan las confirmaciones pendientes de entrada. Las salas caducadas quedan fuera de los nuevos envíos y de la reconexión automática.
- Si falla la consulta de comunidades, la lista conserva la última respuesta de la cuenta activa. Las consultas con problemas transitorios tienen un tiempo de espera y hasta tres reintentos. No se repiten automáticamente operaciones como aceptar una invitación o abandonar un grupo.

## Avisos

Android puede recuperar el registro inicial aunque se cierre la aplicación antes de obtener el primer token. El servidor distingue los registros reemplazados y revocados durante un reintento. El navegador vuelve a intentar el registro si tiene permiso y conexión. En Cuenta, la comprobación de avisos se actualiza al volver a abrir el panel y distingue el estado del permiso, la conexión y el registro.

## Verificación y despliegue

- Pasaron 2.045 pruebas de Angular en Chrome y 101 de Android. También se ejecutaron las comprobaciones de identidad, permisos, sesiones, cifrado, bloqueo y aislamiento de cuentas.
- En Chrome local continuó el audio y video bidireccional tras un reinicio ICE. Tres clientes conectados a un servidor LiveKit local recibieron las pistas cifradas de los otros dos. Ninguna de las dos pruebas usó TURN.
- En cinco aperturas locales sin caché por tamaño, la mediana del primer contenido visible fue de 944 ms a 390 píxeles y de 968 ms a 1.440 píxeles. La compilación estima una transferencia inicial comprimida de 400,41 kB. El paquete inicial sin comprimir supera el objetivo de 2 MB por 16,07 kB. Quedan advertencias de tamaño en los estilos de Cuenta, Llamadas, Chats y Conversación.
- Con PostgreSQL local y datos sintéticos, 480 solicitudes concurrentes por lotes para 240 mensajes terminaron en 2,57 segundos sin pérdidas, duplicados ni errores. Hubo 32 lecturas concurrentes por lotes sobre 4.098 sobres con la misma fecha, sin errores. Son pruebas de laboratorio, no una estimación de capacidad en producción.
- Se probó el intercambio cifrado entre clientes y servidor, incluida la rotación de claves durante ocho turnos. Se simularon seis días sin actividad con sesión vigente y se comprobaron sesiones vencidas y revocadas. Falta comprobar la entrega en teléfonos físicos después de varios días y con distintos operadores.
- Actualiza las dos API desde el mismo commit y comprueba su estado con `tools/check-api-cluster.ps1`. Esta versión mantiene el protocolo de llamadas 2 y no añade migraciones. Para que lleguen avisos a tiempo, al menos una API y el procesamiento de avisos deben mantenerse disponibles. Durante la revisión las dos API públicas en 11.0.5 agotaron el primer plazo de 15 segundos y respondieron al repetir la consulta.
- TURN queda desactivado. Algunas redes móviles y cortafuegos impiden las conexiones directas. La entrega de avisos también depende de permisos, red, proveedor y restricciones del sistema.
- El APK de producción firmado conserva el sufijo histórico `-debug.apk` y tiene la depuración desactivada. El instalador de Windows carece de firma Authenticode.
