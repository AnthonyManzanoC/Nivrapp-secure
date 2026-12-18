# NIVRAPP 11.0.2

17 de diciembre de 2026 · Android build 72

## Mensajes y reconexión

- Nivra vuelve a comprobar la vigencia de la sesión al despertar. Si falla la renovación por falta de conexión, conserva los envíos pendientes y reintenta la conexión en tiempo real. Una sesión revocada sigue sin acceso.
- La creación de cuenta, el ingreso y la renovación admiten una espera mayor cuando el servidor tarda en responder. La aplicación evita repetir operaciones que podrían haber sido aceptadas.
- La cola recuerda si la conexión o las llaves del contacto se recuperaron mientras guardaba un intento fallido. Si se bloquea la app o un chat protegido durante el envío, el texto puede continuar al desbloquear con el mismo identificador.

## Lectura e historial

- Las sesiones reciben los identificadores de los mensajes marcados como leídos. Una entrega tardía puede reconocer una lectura anterior sin apagar el punto verde de un mensaje nuevo. Un recordatorio más reciente conserva su estado.
- Si una conversación falla al sincronizar lecturas, las demás pueden avanzar. Las marcas privadas de la cuenta respetan la privacidad de los vistos y del contenido de una sola vista.
- El primer envío de una cuenta nueva ya no inicia un recorrido del historial anterior. Cuando una copia cifrada no se puede verificar, Nivra intenta recuperar las demás y conserva el punto pendiente para reintentarlo. Una copia sin llaves disponibles no puede abrirse.

## Verificación y despliegue

- Pasaron 1.943 pruebas en Chrome, 85 en Android, 94 en Node y 50 de seguridad por HTTP. También pasaron las de llamadas, bloqueos, notificaciones, acceso e historial.
- En un entorno local con PostgreSQL y cuentas de prueba, dos sesiones recibieron los mismos cambios por WebSocket. Una tercera sesión del contacto quedó fuera de los avisos privados. La prueba de carga completó 480 solicitudes con 16 simultáneas y guardó 240 mensajes únicos sin pérdidas ni duplicados. El cliente y la API completaron ocho intercambios de cifrado híbrido.
- Actualiza las dos API para activar el envío de lecturas por identificador. No hay una migración nueva respecto de 11.0.1. Para llamadas directas en redes restrictivas se necesita configurar TURN.
- El APK de producción conserva el nombre de descarga histórico y la firma de actualización. El instalador para Windows se distribuye sin firma Authenticode.
