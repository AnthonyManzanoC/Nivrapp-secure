# Nivra 12.0.5

Android 85 · Windows x64 · Web

## Mensajes e historial

- Al reabrir una conversación, la cola cifrada conserva los envíos pendientes. Las copias locales de esa cola que versiones anteriores mezclaron con el historial ya no aparecen como una segunda burbuja con reloj. Dos envíos intencionales con el mismo texto se conservan por separado.
- Las conversaciones antiguas solicitan las copias cifradas pendientes al abrir o recorrer el chat, aunque la sincronización general ya haya avanzado.
- En Android, los mensajes con la misma fecha y hora se ordenan también por identificador. Los mensajes caducados y los de una sola vista ya consumidos dejan de ocultar páginas anteriores.
- Cuando faltan identificadores en un registro antiguo, Nivra comprueba que siga autorizado y que coincidan conversación, remitente y fecha antes de cifrar una copia para los demás dispositivos.

## Android y avisos

Cuando Firebase informa que descartó avisos, o falla la renovación del registro, Nivra espera brevemente a que Android guarde la tarea de recuperación. La espera está limitada a dos segundos por operación local. Los avisos dependen de los permisos, la red y la sesión activa.

## Actualización

Instala la actualización sobre la versión anterior y conserva los datos de los equipos que aún tienen mensajes antiguos. Para recuperar contenido cifrado debe existir una copia legible o una copia protegida con sus claves. La actualización respeta borrados, caducidad y mensajes de una sola vista.

El APK de distribución está firmado y conserva el sufijo histórico `-debug.apk` con la depuración desactivada. El instalador de Windows carece de firma Authenticode. Verifica las sumas SHA-256 de la publicación.

[Manual y despliegue de las API](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.5/docs/manual-nivra-12.md#para-quien-administra-las-api)
