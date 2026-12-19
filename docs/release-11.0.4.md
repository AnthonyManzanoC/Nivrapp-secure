# Nivra 11.0.4

19 de diciembre de 2026 · Android build 74

## Mensajes y llamadas

- En Android, un mensaje nuevo del mismo chat puede volver a sonar aunque el anterior siga en la bandeja. Si llega de nuevo el mismo mensaje, se evita la alerta repetida.
- El teléfono conserva el registro de cada sesión en su almacenamiento protegido. Android puede reintentar la renovación en segundo plano tras un corte de red o un fallo temporal de los servicios de Google. Antes de enviar credenciales comprueba que el servidor pertenezca al grupo de servidores autorizado.
- Al cambiar de cuenta, los chats y contactos pueden actualizarse mientras se registra el dispositivo. La respuesta tardía de una sesión anterior se descarta.
- En la web, una pestaña que se cierra al recibir el aviso ya no impide mostrarlo. Se descartan las llamadas vencidas o finalizadas y se vuelve a comprobar la privacidad antes de mostrar una vista previa.
- La API comprueba la sesión al renovar el registro. Una incidencia en el servicio de avisos web ya no detiene los envíos por Firebase. Los reintentos de llamadas alternan el orden de los dispositivos para que un grupo de destinos lentos no bloquee a los demás.

## Interfaz

- La barra lateral sigue el tema oscuro tanto abierta como contraída. El contador de chats sin leer queda en la esquina del icono.
- En **Cuenta → Notificaciones → Comprueba tus notificaciones** puedes ver por separado los permisos, la conexión y el registro. La pantalla detecta si Android bloqueó solo las llamadas o los mensajes y vuelve a comprobarlo al regresar de Ajustes.

## Verificación

- Pasaron 1.980 pruebas en Chrome, 90 pruebas unitarias de Android, 109 pruebas de Node, 50 controles de seguridad HTTP y 31 escenarios locales de compatibilidad entre servidores.
- El recorrido visual con datos ficticios generó 124 capturas. Comprueba los dos temas de la barra lateral, la posición del contador, los gestos de navegación y el regreso a una llamada.
- Con PostgreSQL y transporte de avisos simulado se comprobó el envío a una sesión vigente tras seis días de inactividad. También se comprobó el rechazo de sesiones revocadas, credenciales de otro dispositivo e invitaciones caducadas.
- En una base local aislada, 480 solicitudes HTTP con hasta 16 simultáneas dejaron 240 mensajes únicos en 3,91 segundos, sin pérdidas ni duplicados. Con 4.098 sobres cifrados que compartían la misma marca de tiempo, la mediana de 15 consultas fue 18,9 ms. Otras 32 lecturas con hasta ocho simultáneas terminaron sin errores. Estas cifras corresponden al entorno de prueba.
- Se comprobaron las lecturas en dos sesiones a través de SignalR y ocho intercambios cifrados entre cliente y API con claves híbridas ML-KEM. Pasaron nueve pruebas de interoperabilidad y manejo de claves.
- La entrada pública, el inicio de sesión y los controles de recuperación se revisaron en ambos temas sin usar cuentas reales. En cinco cargas locales sin caché por tamaño de pantalla, la mediana hasta mostrar el primer contenido fue 1,13 s a 390 px y 1,21 s a 1.440 px. El paquete inicial de 2,82 MB sigue por encima del objetivo de 2 MB.

## Instalación y límites

- Para aplicar todos los cambios hay que actualizar los clientes, la web y las dos API. Esta entrega no requiere migraciones nuevas respecto de 11.0.3.
- El APK firmado de producción conserva el nombre de descarga histórico terminado en `-debug.apk`. El instalador de Windows se distribuye sin firma Authenticode.
- En Windows, cerrar la ventana mantiene Nivra en el área de notificación. Elegir **Salir de Nivra** cierra el proceso.
- La entrega requiere una sesión válida, permisos, conectividad y un servicio de avisos disponible. Forzar la detención en Android o restringir la actividad en segundo plano puede impedirla. No se verificó la entrega en un teléfono físico tras varios días.
- Los servidores deben estar disponibles cuando se inicia una llamada. Si tardan en despertar, la invitación puede vencer. En redes restrictivas, las llamadas directas pueden necesitar un servidor TURN.
