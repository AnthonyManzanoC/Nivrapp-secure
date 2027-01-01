# Nivra 12.0.9

## Mensajes e historial

- Leer en la web actualiza la lectura de la cuenta. Cada equipo conserva su descarga pendiente hasta que puede abrir su copia. Las confirmaciones privadas se quedan en la cuenta. Los mensajes de una sola vista siguen consumiéndose en todos los equipos al abrirlos.
- Cuando abres un chat con huecos o vuelve la conexión, Nivra busca los mensajes concretos que faltan y revisa las copias cifradas. Si el servidor acepta solo una parte del lote, reintenta los elementos pendientes después de 2, 6 y 15 segundos. Se respetan las eliminaciones y la caducidad.
- Una confirmación de entrega que llegue antes de la respuesta de envío libera el siguiente mensaje del chat. Se conserva el identificador original al reintentar. Los cambios de hora del teléfono ya no alargan una espera local de red más allá de su límite.
- Dos marcas indican que un equipo de destino pudo confirmar la entrega. Para comprobar la lectura de la otra persona se necesitan confirmaciones públicas. Si ves un reloj, conserva los datos de la aplicación y deja que reintente. Volver a escribir el texto crea otro mensaje.

## Cuenta

Abre tu foto para editar el perfil o pulsa **Tus cuentas** para cambiar de sesión. Los ajustes tienen pantallas separadas, descripciones y búsqueda. Puedes volver con la flecha, el navegador o el botón Atrás de Android. La selección inicial de visibilidad de la foto refleja el valor guardado al abrir el perfil.

En tema claro, la barra lateral se mantiene blanca al abrirla y cerrarla. El logo y el icono del navegador reflejan la apariencia de la cuenta activa. La carga inicial de la web baja de 2,02 a 1,90 MB, con una transferencia estimada de 383 kB.

## Llamadas

La llamada individual comienza con una conexión directa. Si funciona, no se pide una sala de LiveKit. Si falla al conectar, el llamante coordina el cambio de ambos participantes a la misma sala. Tras un cambio de red, se intenta recuperar la conexión directa antes del cambio. Durante ese proceso se conservan el micrófono y la cámara. Las llamadas grupales siguen usando LiveKit desde el principio.

## Instalación

Instala **Nivra-12.0.9-release.apk** (Android 89) sobre la versión anterior. El enlace con nombre antiguo `-debug.apk` contiene el mismo APK firmado por compatibilidad. Para Windows x64 usa **Nivra-12.0.9-Setup.exe** o el ZIP. El instalador de Windows carece de firma Authenticode. Verifica los archivos con **Nivra-12.0.9-SHA256.txt**. No desinstales ni borres los datos si tienes envíos pendientes o un equipo conserva la única copia legible.

## Para quien despliega las API

1. Comprueba que tienes un respaldo de PostgreSQL que puedas restaurar. Conserva las llaves de firma y la configuración compartida. Este parche no añade tablas ni migraciones con respecto a 12.0.8.
2. Actualiza el nodo principal y verifica `/health`, `/health/ready` y una sesión de prueba. Actualiza los otros dos al mismo commit antes de habilitar el relevo y publicar el cliente web. Los clientes 12.0.9 descartan servidores alternativos anteriores a 12.0.9 aunque respondan y compartan la huella del conjunto.
3. Ejecuta `pwsh -NoProfile -File tools/check-api-cluster.ps1 -ExpectedCallProtocol 2 -ExpectedVersion 12.0.9`. Revisa que las tres filas coincidan y valida las notificaciones en teléfonos reales. La comprobación de versión sale con código 3 si falta un nodo o sigue en otra versión. TURN permanece desactivado.
4. Prueba con dos cuentas. Envía texto y foto, lee en la web, reconecta el teléfono y verifica que reciba ambos sin marcar de nuevo como no leído. Repite al revés y con un nuevo inicio de sesión.

## Alcance de las pruebas

Pasaron 2.203 pruebas en Chrome y 100 pruebas de escritorio e integración. En Android pasaron 114 pruebas unitarias y 29 del emulador. Se comprobó la instalación de la versión firmada sobre 12.0.8 y el arranque sin perder la fecha original de instalación. La restauración en un navegador limpio se verificó con almacenamiento y cifrado reales y respuestas de servidor simuladas. Se comprobó que los mensajes eliminados, de una vista o caducados no reaparecieran. Las pruebas de la aplicación para llamadas cubren el uso de cero solicitudes de sala con conexión directa sana, la conmutación, el cierre y el reingreso grupal con eventos simulados.

En laboratorio con PostgreSQL y cuatro clientes conectados, cada uno recibió 32 mensajes, incluidas cuatro imágenes cifradas verificadas byte por byte. En el escenario de desconexiones se comprobaron los 38 identificadores en cada cliente. La web recuperó 29 y el teléfono simulado 37 de forma automática. Se probaron los permisos, la separación de cuentas, los recibos privados y la interoperabilidad del cifrado.

El historial antiguo depende de una copia cifrada recuperable o de una sesión que conserve las llaves y el contenido. La actualización no reconstruye datos borrados ni mensajes sin una copia recuperable. Queda por comprobar la entrega de avisos tras 48–72 horas de reposo en dos teléfonos reales y la transición de Wi-Fi a datos durante una llamada.

[Manual y recuperación del historial](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.9/docs/manual-nivra-12.md)
