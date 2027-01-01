# Nivra Private Messenger

Código actual **12.0.8**, Android **build 88**. Revisión del 31 de diciembre de 2026.

**API 12.0.8 en `main`**. Despliega la misma versión en todas las réplicas antes de volver a habilitar los nodos suspendidos. Las credenciales migradas requieren una API compatible. La apertura privada de chats nuevos requiere la migración `20261230010000_DirectFirstContact` en las dos API. Antes de actualizar ambos servicios, respalda PostgreSQL y revisa la [migración y las pruebas](docs/manual-nivra-12.md#para-quien-administra-las-api).

Nivra es un mensajero con chats privados y grupales, contactos, comunidades, historias, listas de difusión, bóveda y llamadas. Comparte una interfaz Angular/Ionic entre Web, Android (Capacitor) y Windows (Electron); la API .NET usa PostgreSQL y SignalR.

La [revisión de estabilidad del 14 de noviembre](docs/reliability-review-2026-11-14.md) registra fallos reproducidos, correcciones locales, comprobaciones del servicio público y un recorrido de aceptación por función y dispositivo.

## Empezar a usar Nivra

La primera entrada a Chats en una cuenta que aún no vio la guía abre **Guía de Nivra**. Presenta de una en una cinco tareas: revisar el perfil, agregar un contacto, enviar un mensaje, llamar y preparar la recuperación. Permite entrar directamente a Chats y volver desde **Cuenta → Guía de Nivra**. El progreso es una lista de prácticas marcada por el usuario, guardada por cuenta en ese dispositivo; no certifica que la recuperación esté configurada.

La guía incluye dieciséis áreas funcionales con accesos directos, buscador y explicaciones de los estados de mensajes y la recuperación automática. Los enlaces de invitación, chats específicos y acciones de llamadas mantienen su destino. Cuenta también incorpora **Notificaciones → Comprueba tus notificaciones**, disponible directamente en /app/notification-check.

**Recuperación:** recuperar el acceso permite entrar de nuevo. El correo verificado ayuda a restablecer la contraseña y la frase protege la identidad de cuenta. Con esa identidad y la API actualizada, las copias cifradas disponibles del historial se recuperan en segundo plano en los equipos nuevos. Perder todas las copias o sus llaves impide reconstruir mensajes antiguos.

## Matriz del estado real

El [manual de Nivra 12](docs/manual-nivra-12.md) reúne las instrucciones para usuarios, la recuperación del historial, las pruebas y el despliegue de las API. Consulta también la [nota de la versión 12.0.8](docs/release-12.0.8.md).

| Área | Estado en código | Dependencias y límites |
| --- | --- | --- |
| Web | Implementada | Servidor web con rutas SPA y API autorizada por CORS. |
| Android | Proyecto nativo, push, almacenamiento y llamadas | APK firmado con el certificado existente. Validar permisos, batería y fabricantes en teléfonos físicos. |
| Windows | Electron e instalador NSIS | Avisos del sistema mientras la app está ejecutándose; no requiere token FCM. |
| iOS | Dependencias compartidas | No hay proyecto iOS generado ni instalador. Requiere macOS/Xcode, firma y configuración Apple. |
| Bienvenida y guía | Implementadas en el cliente compartido | Progreso local por cuenta. Nuevos textos completos en español e inglés; otros idiomas usan el fallback existente. |
| Diagnóstico de avisos | Permiso, conexión, servicio y registro por dispositivo | En Android consulta permiso nativo. Windows explica sus avisos del sistema. No simula una prueba de entrega FCM. |
| Acceso y dispositivos | Alias/ID, QR, sesiones, revocación | La autenticación Firebase por teléfono se conserva; su activación sigue pendiente por decisión del propietario. |
| Contactos | Solicitudes, invitaciones y bloqueo | Las cuentas privadas requieren identificación exacta o pase. |
| Chats y grupos | Mensajes, adjuntos, edición, reacciones, recibos y cola cifrada con programación de textos | Los envíos programados y reintentos requieren la cuenta abierta, desbloqueada y con conexión; se retoman al volver. |
| Notas propias y difusión | Implementadas | Las difusiones se entregan por conversaciones privadas. |
| Comunidades | Agrupación de grupos, miembros e invitaciones | Permisos por rol; límites de código no equivalen a capacidad de carga comprobada. |
| Historias/Mundo | Texto y multimedia, audiencia y respuestas | Revisar audiencia antes de publicar. Formato criptográfico propio. |
| Chat incógnito | Vista temporal con estado del contacto, salida al chat y diseño claro/oscuro | Ambos deben entrar antes de enviar. Una salida o desconexión cierra la sala; los participantes pueden conservar capturas. |
| Bóveda y salas | Contenido oculto al bloquear, acceso e invitaciones cifradas | Cerrar la vista de una sala persistente permite volver. El borrado al salir y la caducidad siguen aplicándose. Voz requiere LiveKit. |
| Mensajes cifrados | Double Ratchet con vodozemac, saludo híbrido X25519/ML-KEM-768 | Composición propia de Nivra; auditoría independiente pendiente. No es el formato de Signal. |
| Identidad recuperable | Certificados de dispositivos y copias cifradas | Recuperar identidad no restaura automáticamente el historial. |
| Historial multidispositivo | Transferencia aprobada y reanudable | Necesita un origen autorizado que conserve datos/llaves; no recupera mensajes eliminados o vencidos. |
| Llamadas directas | WebRTC y señalización protegida | TURN sigue pendiente de operación; algunas redes pueden fallar. La conexión directa puede revelar IP entre participantes. |
| Llamadas grupales | LiveKit y cifrado por publicador | Configuración LiveKit y validación física; revisión externa de distribución de claves pendiente. |
| Pantalla, juegos y traducción | Implementadas según plataforma | Permisos del sistema; traducción depende del dispositivo. Juegos se cargan al usarlos. |
| Monetización | Endpoints de planes y anuncios | No implica pasarela de pagos ni suscripciones comerciales operativas. |
| Remitente sellado | Diseño documentado | No activado; no se promete ausencia de metadatos. |

## Arquitectura y carga inicial

- nivra-app: Angular/Ionic; rutas de pantallas con carga diferida.
- Nivra.Api: API .NET 10 LTS, PostgreSQL/Entity Framework y SignalR.
- android: integración Capacitor y funciones nativas.
- Nivra.Desktop: Electron, almacenamiento protegido y actualización.
- crypto: motor común Rust/WASM, pruebas y laboratorios históricos.
- checks, tools y .github/workflows: validación y publicación.

LiveKit se importa al conectar una sala que lo necesita. Sus proveedores de llaves se cargan por separado; se conserva el requisito de activar el cifrado antes de publicar medios. El motor de juegos se descarga al crear/recibir una partida y su panel al abrirlo. Bóveda y Comunidades mantienen sus rutas diferidas.

La medición de compilación local pasa de 3,23 MB iniciales a aproximadamente 2,73 MB. Es tamaño de recursos, no una medición de velocidad, batería o memoria en teléfonos. Android incluye todos los recursos dentro del APK y los carga al necesitarlos; no depende de descargarlos de Internet al abrir cada función.

## Ejecutar en desarrollo

Requisitos: .NET 10 LTS, PostgreSQL, Node y npm compatibles con Angular 20; JDK 21 y Android SDK para Android. Usar secretos por variables de entorno o gestor del proveedor.

~~~powershell
npm ci
npm --prefix nivra-app ci
npm --prefix Nivra.Desktop ci
$env:ASPNETCORE_ENVIRONMENT = "Development"
dotnet run --project Nivra.Api/Nivra.Api.csproj --urls http://localhost:5055
~~~

En otra terminal:

~~~powershell
npm run web:start
~~~

La configuración de conexión y los secretos son propios del entorno. No copiar credenciales de producción a archivos versionados. La API aplica migraciones al arrancar: revisar y respaldar antes de desplegar.

## Comprobar y empaquetar

~~~powershell
dotnet build Nivra.sln
npm --prefix nivra-app run build
$env:CHROME_BIN = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node nivra-app/node_modules/@angular/cli/bin/ng.js test --watch=false --browsers=ChromeHeadlessNoGpu --progress=false
powershell -NoProfile -File checks/run-security-checks.ps1
npm run cap:sync
npm --prefix Nivra.Desktop run build-exe
npm --prefix Nivra.Desktop run build-installer
~~~

Android: tools/build-android-production.ps1 exige la llave existente y sus contraseñas por entorno. tools/verify-release.ps1 verifica versiones, firma, recursos web e integridad antes de producir el feed. Nunca anunciar instaladores sin esta comprobación. Consultar [publicación](docs/release-update-feed.md).

## Configuración de producción

Configurar como mínimo: conexión PostgreSQL; Security__TokenSigningKey estable y secreto; almacenamiento cifrado local o S3; CORS; push FCM/WebPush según plataforma; URL/credenciales LiveKit para salas; TURN para redes restrictivas. No exponer claves de servicio en clientes ni repositorios.

Las opciones de ratchet de producción son Ratchet__Enabled=true, Ratchet__RequireHybrid=true y laboratorios desactivados. /health informa vida; /health/ready permite comprobar preparación efectiva. Los valores del proveedor pueden sustituir los del repositorio.

Las llamadas directas aceptan credenciales TURN temporales. En ambos nodos API, configura `WebRtc__Turn__Urls__0` para TURN/UDP, `WebRtc__Turn__Urls__1` para TURN/TLS y `WebRtc__Turn__SharedSecret` con el secreto de al menos 32 caracteres configurado en coturn (`use-auth-secret`). `WebRtc__RelayOnly=true` exige que las llamadas directas usen el relé. `/health/ready` informa por separado `webrtcRelayConfigured` y `groupCallsConfigured`. Comprueba el audio y video desde redes distintas después de desplegar. [coturn](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf) · [LiveKit](https://docs.livekit.io/transport/self-hosting/deployment/)

Consultar [preparación de seguridad](nivra-app/docs/security-production-readiness.md), [identidad y recuperación](docs/account-identity-recovery-9.1.0.md) y [límites de remitente sellado](docs/sealed-sender-deployment-gates.md).

## Límites de la validación

Compilar, aprobar pruebas y recibir una llamada en un teléfono real son evidencias distintas. La auditoría criptográfica externa, las pruebas con usuarios nuevos, los ensayos físicos de llamadas/notificaciones y las pruebas de carga deben registrarse con sus resultados. Ningún indicador de configuración garantiza entrega ni funcionamiento sin fallos en todas las redes y dispositivos.
