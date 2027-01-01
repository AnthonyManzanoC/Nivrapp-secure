# Nivra 12.0.8

Android 88, Windows x64 y web. [Manual de uso y despliegue](https://github.com/AnthonyManzanoC/Nivrapp-secure/blob/v12.0.8/docs/manual-nivra-12.md).

## Para actualizar sin perder tus datos

- **Android**. Descarga `Nivra-12.0.8-release.apk` e instálalo sobre tu versión actual. Si el actualizador anterior rechaza la nueva firma, abre el APK oficial desde Descargas. Conserva la instalación y sus datos. El archivo con el nombre histórico `-debug.apk` permite atender enlaces antiguos y tiene exactamente la misma suma que el APK de producción. Se verificó la actualización de 12.0.7 a 12.0.8 en el emulador de Android 16.
- **Windows**. Usa `Nivra-12.0.8-Setup.exe` o el ZIP x64. El instalador no tiene firma Authenticode. Verifica el SHA-256 de tu descarga con `Nivra-12.0.8-SHA256.txt`.
- **Web**. Vuelve a abrir Nivra para cargar la nueva versión. Antes de borrar datos o cerrar la última sesión con los mensajes disponibles, comprueba tu método de recuperación y que el historial se abra en otro equipo.

## Cambios

- **Acceso**. Puedes escribir un alias con o sin arroba. Usa la arroba si el alias es numérico. El cliente distingue entre falta de red y un servidor que no responde. Los clientes incluyen la dirección activa y comprueban la identidad del servicio antes de cambiar de servidor.
- **Historial**. Al entrar, Nivra intenta abrir las copias cifradas disponibles con la identidad de tu cuenta. Al abrir un chat con huecos, reconectar o recibir novedades de otras sesiones, prioriza mensajes recientes y reintenta en segundo plano a los 2, 6 y 15 segundos. Si faltan copias, aparece **Recuperar historial anterior**. Solo se pueden recuperar los mensajes que aún tengan una copia utilizable y su llave. Los mensajes de una sola vista quedan fuera del archivo.
- **Llamadas**. Las llamadas individuales empiezan directamente entre los equipos. Con la API y los dos clientes actualizados y compatibles, quien inició la llamada puede pasar automáticamente a una sala cifrada de LiveKit si falla la conexión directa. El cambio de red da tiempo a recuperar la conexión antes de pasar a la sala. Este recurso consume cuota de LiveKit. TURN permanece sin activar.
- **Android**. Se actualizó la selección de servidor del registro de avisos en segundo plano. Revisa **Cuenta → Notificaciones → Comprueba tus notificaciones**. Una señal de aceptación del proveedor no confirma que el teléfono haya sonado.

## Antes de desplegar las API

1. Respalda PostgreSQL y prueba una restauración en un entorno separado. Comprueba las migraciones `DirectFirstContact` y `PushDestinationProgress`. Actualiza el servicio activo y luego cada réplica antes de reactivarla. Evita servir versiones mixtas después de migrar credenciales.
2. La nueva API acepta una credencial derivada en el cliente separada del cifrado del historial. La migración de una cuenta anterior necesita verificar su contraseña anterior una vez. Las API anteriores y clientes antiguos conservan el flujo anterior. Comprueba que el identificador y la recuperación siguen funcionando con una cuenta de prueba.
3. Verifica `/health`, `/health/ready` y `tools/check-api-cluster.ps1 -ExpectedCallProtocol 2`. Un único nodo disponible no ofrece redundancia. Con TURN desactivado, el indicador de relay TURN puede permanecer desactivado aunque LiveKit esté configurado.
4. Confirma las huellas del certificado en Firebase y los enlaces de Android. Prueba en dos teléfonos el reposo de 48–72 horas, el cambio de Wi-Fi a datos y la entrega de textos y fotos con un equipo desconectado. Comprueba la lectura en ambas sesiones y la recuperación en un equipo nuevo.
