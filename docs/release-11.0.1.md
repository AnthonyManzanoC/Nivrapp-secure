# NIVRAPP 11.0.1

15 de diciembre de 2026 · Android build 71

## Lectura en Chats

- El menú de cada conversación permite marcarla como leída o como no leída. El estado se guarda por cuenta y se actualiza en sus otras sesiones.
- El punto verde y el filtro «No leídos» distinguen entre mensajes por leer, recordatorios manuales e historial cifrado pendiente.
- Marcar como no leído conserva los vistos ya enviados. Las confirmaciones públicas siguen respetando la privacidad y se aplican al contenido visto en el chat. Una tarjeta de una sola vista puede dejar de contar como no leída sin abrir su contenido.
- Marcar como leído procesa los mensajes ya guardados. Uno que llega después conserva su estado aunque tenga la misma fecha del servidor.

## Historial y primer inicio

- Otra sesión puede recuperar primero los mensajes y fotos que acaban de sincronizarse. El historial anterior conserva su punto de avance, y volver del segundo plano comprueba una ventana de mensajes recientes.
- Durante la activación de una cuenta nueva, se omite la búsqueda inicial de historial anterior y se mantiene la preparación para recibir el primer mensaje. Si llega una actualización real de otro equipo, la recuperación vuelve a estar disponible.
- Se conservan el cifrado de extremo a extremo, la pertenencia al chat y las reglas de caducidad, borrado y una sola vista.

## Despliegue

La API aplica la migración 20261215010000_ConversationInboxState al iniciar. El APK conserva la firma de actualización. El instalador de Windows se distribuye sin firma Authenticode.

## Verificación

- Pasaron 1.914 pruebas de Angular, 85 casos unitarios de Android y 50 comprobaciones de seguridad por HTTP. El menú y el filtro se comprobaron en Chromium a 390 y 1.366 px.
- PostgreSQL verificó 13 casos de lectura y recordatorios entre sesiones, incluidos los mensajes que llegan después y la privacidad de los vistos. Ocho intercambios con el cifrado híbrido Double Ratchet y ML-KEM pasaron por la API y PostgreSQL.
- En un entorno aislado, 480 solicitudes de envío y reintento con hasta 16 simultáneas guardaron 240 mensajes únicos en 5,15 s. También pasaron 32 lecturas de historial con hasta 8 simultáneas. La prueba usó cuentas sintéticas.
