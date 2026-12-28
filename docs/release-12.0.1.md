# Nivra 12.0.1

27 de diciembre de 2026 · Android 81 · Windows x64 · Web

[Manual de uso, recuperación y pruebas](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.1/docs/manual-nivra-12.md)

## Registro y perfil

Elige **ID Nivra** para recibir un alias automático o **Alias** para escribir el tuyo. **Inspirarme** propone combinaciones editables. Puedes guardar un alias con el nombre vacío y volver a entrar con el nuevo alias o con el ID de siempre. El perfil guarda solo los campos editados. Si falla la conexión, **Reintentar** vuelve a guardar los cambios pendientes.

## Historial cifrado

Cuando falta un mensaje en un equipo vinculado, Nivra puede solicitar la copia exacta al recibir un aviso de disponibilidad o una lectura adelantada. El aviso no contiene el texto. La sincronización da prioridad a lo reciente mientras recupera el historial anterior.

Nivra revisa las copias pendientes al recuperar la conexión. Si un mensaje sigue pendiente, abre el chat y pulsa **Reintentar**. Si solo puedes leerlo en otro equipo autorizado, conecta ese equipo y abre Nivra para que pueda compartir la copia cifrada. Conserva esa sesión hasta que el mensaje aparezca en el otro dispositivo.

La recuperación requiere una copia autorizada y las llaves correspondientes. Los mensajes caducados o de una sola vista ya abiertos no se restauran.

## Envíos pendientes

Si se corta la conexión antes de confirmar un envío de texto, Nivra consulta su identificador antes de volver a enviarlo. Dos mensajes con el mismo texto se tratan como envíos distintos. El reloj indica que todavía falta la confirmación. Conserva la sesión del equipo donde escribiste el mensaje hasta que se confirme.

## Cierre de sesión

Al salir, Nivra oculta los chats mientras carga la pantalla de acceso. Si se interrumpe la navegación, **Reintentar** vuelve a abrir esa pantalla sin repetir el cierre de sesión.

## Instalación y operación

- El APK firmado de producción conserva el nombre histórico `-debug.apk` por compatibilidad con las actualizaciones. La depuración está desactivada.
- Windows x64 ofrece un instalador y un ZIP. El instalador carece de firma Authenticode. Comprueba las sumas SHA-256 de la publicación.
- Actualiza manualmente las dos API desde esta versión para habilitar todas las correcciones. No hay migraciones nuevas. TURN sigue desactivado.
- Pasaron 2.114 pruebas del cliente, pruebas de alta y entrega con PostgreSQL y llamadas locales con audio y video simulados. El manual detalla los resultados y lo pendiente de comprobar en teléfonos y redes reales.
