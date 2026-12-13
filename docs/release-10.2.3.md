# Nivra 10.2.3

Android build 67 y Windows x64.

- Android muestra los avisos privados de mensajes y llamadas entrantes desde su servicio nativo cuando Nivra está cerrada, en segundo plano o con la pantalla bloqueada. Si el chat está abierto y listo, la aplicación maneja el aviso directamente. Los avisos con vencimiento respetan su plazo.
- Al tocar un aviso en Android se verifica la cuenta y el dispositivo antes de abrir el chat o la llamada. Al regresar, Nivra sincroniza el historial si Firebase descartó entregas pendientes.
- La cola cifrada retira los textos vencidos, incluso sin conexión. La limpieza conserva los borradores y permite que los otros chats sigan enviando.
- La guía y el diagnóstico de notificaciones respetan la barra de estado y la navegación de Android. Los controles se mantienen accesibles en pantallas estrechas.

## Actualización de la API

Despliega el mismo commit de `main` en ambos servicios de la API. Con esta versión, Firebase puede conservar avisos de distintos chats cuando el equipo se queda sin conexión. Android sigue agrupando los avisos de un mismo chat en la bandeja. El cambio de la 10.2.3 carece de migraciones nuevas.

## Validación

Las pruebas en emulador publicaron un aviso de chat y uno de llamada con la app cerrada y un registro de notificaciones de cuatro días de antigüedad simulada. También verificaron caducidad, cancelación y aislamiento entre cuentas. La entrega desde Firebase con varios días de reposo en un teléfono físico queda pendiente de comprobación. La recepción requiere conexión, permiso de notificaciones y que Android permita la entrega. Después de usar **Forzar detención**, vuelve a abrir Nivra.

El APK conserva el certificado de las versiones instaladas. El instalador de Windows se distribuye sin firma Authenticode. Los instaladores incluyen los mismos recursos web y se publican con sus hashes SHA-256.
