# NIVRAPP 11.0.0

14 de diciembre de 2026 · Android build 70

## Mensajería

- La cola cifrada vuelve a abrirse al recuperar el almacenamiento. Mantiene el identificador de cada envío y conserva las copias que no puede autenticar.
- El primer envío solicita la preparación del cifrado en el dispositivo de destino. Al recibir su confirmación, reintenta los mensajes pendientes del chat.
- El estado de lectura se sincroniza por mensaje entre las sesiones de una cuenta. Para marcarlo como leído debe estar visible en el chat activo. Las confirmaciones privadas respetan los ajustes de la cuenta.
- El historial recuperable se actualiza en el chat abierto. Los avisos de mensajes pendientes se agrupan sin perder su lugar en el historial.

## Chats

- Chats recupera nombres y fotos conocidos de la caché cifrada de la cuenta al volver a abrir. Los cambios de perfil y de permisos se siguen actualizando.
- El buscador deja el texto y sus acciones en una fila también en pantallas estrechas.
- El fondo del chat queda dentro del historial y los avisos de sincronización ocupan menos espacio.

## API e instaladores

La sincronización persistente de lectura usa la migración 20261214010000_AccountMessageReads. La API aplica sus migraciones al iniciar. El despliegue de la API se realiza por separado.

La publicación incluye el APK de Android, el instalador de Windows y el ZIP portátil. El APK mantiene la firma de las instalaciones existentes. El instalador de Windows se distribuye sin firma Authenticode.

## Verificación

- PostgreSQL aislado procesó 480 solicitudes HTTP de envío y reintento con hasta 16 simultáneas. Persistieron 240 mensajes únicos en 8,66 s, sin errores, pérdidas ni duplicados.
- Con 4.098 mensajes empatados en el historial, una página de 30 registros tardó 33,3 ms de mediana y 49,7 ms en la medición más lenta de 15 muestras. Pasaron 32 solicitudes de lectura con hasta 8 simultáneas.
- La interoperabilidad ejecutó ocho intercambios de Double Ratchet con preclaves ML-KEM reales sobre .NET y PostgreSQL. También comprobó revocación de sesiones, rechazo de destinatarios ajenos y consumo único de preclaves.
- Las auditorías de dependencias de producción de npm y de dependencias NuGet transitivas devolvieron cero hallazgos. El entorno de compilación conserva avisos bajos y moderados de herramientas de desarrollo.
- En Chromium se verificaron la búsqueda, el botón Atrás y el botón Limpiar entre 320 y 1.366 px en ambos temas. El historial se comprobó a 390 y 1.280 px.
- Pasaron 1.907 pruebas de Angular y se verificaron los 85 casos unitarios de Android. La compilación web inicial quedó en 2,81 MB, con 574 kB de transferencia estimada e indicaciones de presupuesto de tamaño.
- Las pruebas usaron cuentas de prueba y un entorno aislado. Las cifras miden ese entorno y queda la prueba en los equipos físicos del usuario.
