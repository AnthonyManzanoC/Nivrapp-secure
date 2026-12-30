# Nivra 12.0.4

Android 84 · Windows x64 · Web

## Avisos y llamadas

- En Android, al renovar el registro de avisos de una segunda cuenta, el trabajo nuevo puede empezar aunque la primera siga esperando un reintento. Se conservan los registros pendientes de las dos cuentas.
- Con la llamada minimizada, la barra de estado ocupa su espacio una sola vez. El encabezado del chat aparece justo debajo de la llamada.

## Historial y acceso

- Al vincular por QR viene seleccionada la opción **Sincronizar mi historial**. Usa un equipo de confianza y comprueba la solicitud en el dispositivo que autoriza el acceso. Puedes desmarcarla antes de escanear.
- Al volver a la app, Nivra vuelve a consultar los mensajes recientes aunque haya quedado una petición anterior en curso. Si una copia tarda en llegar, puedes seguir leyendo y reintentar desde el chat.
- El chat agrupa las copias pendientes y evita repetir el aviso de recuperación. Las respuestas identifican cuándo falta el original. Para recuperar historial antiguo se necesita una copia válida y las claves correspondientes.

## Instalación

Conserva los datos locales al actualizar. El APK firmado mantiene el sufijo histórico `-debug.apk` por compatibilidad y se compiló con la depuración desactivada. El instalador de Windows x64 carece de firma Authenticode. Comprueba los archivos con las sumas SHA-256 de la publicación.

Las pruebas con cuatro sesiones verificaron 32 mensajes con conexión continua y 38 en otra conversación con desconexiones. Los avisos se probaron en emulador y con proveedor simulado. La entrega real depende de la red, de los permisos y del sistema operativo.

Para actualizar ambas API, respalda PostgreSQL y revisa la [migración de avisos y las pruebas](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.4/docs/manual-nivra-12.md#para-quien-administra-las-api).
