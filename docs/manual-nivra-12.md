# Manual de Nivra 12

**Versión 12.0.9 · Android 89 · Windows x64 · Web** · [Estado y pruebas](#estado-y-pruebas) · [Descargas](https://github.com/AnthonyManzanoC/Nivrapp-secure/releases/tag/v12.0.9)

Esta guía cubre la [web de Nivra](https://nivrapp-secure.vercel.app/), Android y Windows. Los nombres pueden variar con el idioma. En el teléfono, toca la barra inferior o desliza la pantalla entre pestañas. El indicador sigue la sección activa. En una pantalla grande, usa la barra lateral y el panel de conversaciones.

En **Cuenta**, toca tu foto o nombre para editar el perfil, **Tus cuentas** para cambiar de sesión o el icono QR para compartir tu pase. Puedes buscar un ajuste y abrirlo en su propia pantalla. Al volver se conserva la búsqueda. En **Dispositivos** puedes revisar accesos y abrir **Vincular por QR**. Para el correo y la frase, entra en **Perfil → Recuperación de cuenta**.

**Si faltan mensajes, conserva la sesión que todavía los muestra.** Antes de cerrar sesión, borrar datos o reinstalar, sigue los pasos de [recuperación del historial](#si-faltan-mensajes-en-un-equipo). Si solo ves un reloj junto al mensaje, revisa primero [los estados de envío](#qué-significan-el-reloj-y-las-marcas).

[Primer acceso](#primer-acceso) · [Sesiones](#sesiones-y-recuperación) · [Chats](#chats-y-contactos) · [Comunidades](#grupos-comunidades-y-difusión) · [Mundo](#mundo-e-historias) · [Bóveda](#bóveda-salas-y-chat-incógnito) · [Llamadas y juegos](#llamadas-video-y-juegos) · [Avisos](#notificaciones) · [Operación](#para-quien-administra-las-api)

## Primer acceso

### Instalar o actualizar

- **Web.** Abre el sitio en un navegador actualizado. Usa un perfil normal en tu equipo de confianza. Las ventanas privadas y la limpieza de datos del sitio pueden eliminar la sesión y copias locales.
- **Android.** Descarga el APK desde [las publicaciones oficiales](https://github.com/AnthonyManzanoC/Nivrapp-secure/releases/latest). Si Android lo solicita, permite instalar desde esa fuente solo durante la instalación. Elige `Nivra-12.0.9-release.apk`. Si el actualizador integrado anterior rechaza la firma, abre el APK oficial desde Descargas e instálalo encima, conservando los datos. El nombre anterior `-debug.apk` enlaza al mismo archivo de producción para clientes antiguos. Comprueba la versión y la suma SHA-256. Si el sistema rechaza una actualización por firma incompatible, conserva la instalación anterior y consulta al operador.
- **Windows x64.** Usa el archivo terminado en `-Setup.exe` o el ZIP de la misma publicación. El instalador de la versión 12.0.9 carece de firma Authenticode. Si Windows muestra una advertencia, comprueba el origen y la suma antes de continuar. Con PowerShell, ejecuta `Get-FileHash -Algorithm SHA256 -LiteralPath "C:\ruta\al\instalador.exe"` y compara el resultado completo con el archivo de sumas de la publicación.
- **Actualizaciones.** Revisa **Cuenta** para ver las opciones de tu plataforma. Antes de cambiar de equipo, comprueba tu recuperación, los envíos pendientes y las notas locales. Este proyecto no incluye instalador nativo para iOS.

### Crear una cuenta o volver a entrar

1. Abre **ID / Alias → Crear cuenta privada**. Con **ID Nivra** se asignan un identificador de nueve dígitos y un alias. Con **Alias** puedes elegirlo al registrarte. **Inspirarme** propone un alias editable. El servicio comprueba su disponibilidad al guardar.
2. Para el alias utiliza de 3 a 32 letras de la A a la Z, números, puntos, guiones o guiones bajos. El nombre de perfil es el que verán las personas autorizadas. Si ya tienes una cuenta, selecciona **Entrar** y usa tu ID o tu `@alias`. Escribe la arroba para distinguir un alias numérico de un ID.
3. Elige una contraseña única de 10 caracteres como mínimo. Guarda la contraseña fuera del chat. El acceso por SMS aparece como opción en pruebas. El alta privada funciona sin teléfono ni correo.
4. En **Cuenta → Perfil**, revisa tu nombre, foto y alias. Pulsa **Copiar ID** y guárdalo. Comparte el ID, el alias o tu pase con tus contactos. Nunca compartas la contraseña ni la frase de recuperación.
5. La **Guía de Nivra** se puede omitir con **Ir a mis chats** y volver a abrir desde **Cuenta**. Marcar una práctica como hecha solo registra tu progreso en este dispositivo.

### Cambiar el alias sin perder el ID

En **Cuenta → Perfil** escribe el alias o pulsa **Inspirarme**. La sugerencia se puede editar. Revisa que esté disponible y pulsa **Guardar perfil**. El nombre es opcional. Cambiar el alias conserva el ID, los chats y la cuenta. Para volver a entrar, usa el ID de siempre o el nuevo alias.

Si otra persona eligió ese alias mientras editabas, cambia la sugerencia. Si falla la conexión, deja el formulario abierto y pulsa **Reintentar** al volver a estar en línea. **Descartar** elimina las modificaciones pendientes del formulario. Cuando edites desde dos equipos, comprueba el último valor guardado antes de modificar el mismo campo.

Si no eliges un nombre, el perfil muestra tu alias una sola vez. Al añadir un nombre distinto, aparecerá sobre el alias.

### Ajustar la aplicación

En **Cuenta**, busca el ajuste por nombre. En **Apariencia** elige tema, fondo e icono de la aplicación. Los acabados del icono son **Original**, **Esmeralda** y **Marfil**. En Android el lanzador puede tardar en reflejar el cambio. Elige el idioma desde Cuenta o desde el selector de idioma de la pantalla de acceso.

## Sesiones y recuperación

### Añadir otro equipo a la misma cuenta

1. En el nuevo equipo entra con tu ID o alias y contraseña, o selecciona el acceso por **QR**. El código se genera al tocar la pestaña. **Sincronizar mi historial** viene marcado al generar el QR. Déjalo activado para solicitar las copias cifradas disponibles. Si prefieres vincular sin traer el historial anterior, desmárcalo antes de escanear el nuevo código. Vincula solo equipos de confianza.
2. Si usas QR, abre **Cuenta → Vincular por QR** en el equipo que ya tiene tu cuenta. Escanea únicamente el código que acabas de generar tú. Revisa la solicitud antes de autorizar. Si vence, genera otro.
3. Mantén ambos equipos conectados y desbloqueados durante la transferencia. Revisa **Cuenta → Dispositivos** y confirma que reconoces las sesiones activas. Revoca los equipos perdidos o desconocidos.
4. Comprueba una conversación reciente y una anterior. Una vez vinculado, un equipo autorizado puede recibir mensajes nuevos aunque el teléfono esté desconectado. Recuperar mensajes antiguos puede requerir una copia cifrada disponible o la ayuda de otro equipo autorizado.

**Cambiar de cuenta.** Puedes guardar dos cuentas en un mismo dispositivo. Usa **Cuenta** para añadir la segunda o volver a la anterior. Verifica el perfil activo antes de enviar, aceptar una invitación o compartir un archivo. Cada cuenta conserva su propio historial.

**Cerrar sesión.** Revisa primero los textos pendientes y programados. Pulsa **Salir** o **Cerrar sesión**. Los chats se ocultan mientras se abre el acceso. Si la transición se interrumpe y aparece **Reintentar**, úsalo para continuar hacia el acceso. Para seguir recibiendo avisos de esa cuenta, deja la sesión iniciada.

### Preparar la recuperación

- **Acceso.** Verifica un correo desde **Cuenta → Perfil → Recuperación de cuenta**. Si olvidas la contraseña, abre **¿Olvidaste tu contraseña?** y sigue las instrucciones del correo verificado. Si todavía tienes otra sesión abierta, consérvala mientras revisas las opciones de recuperación.
- **Identidad.** En **Cuenta → Perfil → Recuperación de cuenta**, guarda la frase de 24 palabras en orden, fuera de Nivra y en un lugar privado. Puede ser necesaria para recuperar la identidad después de cambiar la contraseña o perder tus equipos. No la pegues en un mensaje ni la envíes a soporte.
- **Historial.** Recuperar el acceso y las llaves permite abrir las copias autorizadas que se conserven. Si desaparecieron todas las copias o todas las llaves necesarias, no se puede reconstruir el contenido. Las notas de Bóveda tienen almacenamiento local independiente.

### Si faltan mensajes en un equipo

1. **Comprueba la cuenta.** Compara el ID Nivra de ambos perfiles. Busca el chat correcto en **Todos** y **Archivados**. Quita filtros de búsqueda.
2. **Distingue envío de recuperación.** Si el equipo donde escribiste muestra un reloj, todavía falta confirmar el envío. Si ya puedes leer el mensaje allí y el otro muestra **Historial cifrado pendiente**, continúa en el equipo que no lo abre.
3. **Recupera la conexión.** Actualiza ambos clientes. Abre Nivra con la cuenta desbloqueada y espera a que termine la reconexión. La app revisa las copias al reconectar y da prioridad a las recientes. Una cuenta recién creada puede empezar sin historial anterior.
4. **Pide la copia concreta.** Nivra vuelve a buscar las copias pendientes al recorrer mensajes antiguos. Abre la conversación y pulsa **Reintentar** junto al mensaje pendiente. Si aparece **Sincronizar historial anterior**, abre esa opción y revisa las indicaciones de identidad o vinculación. No hace falta reenviar el texto como un mensaje nuevo.
5. **Si solo un equipo tiene el mensaje**, mantenlo conectado con la cuenta abierta para que pueda compartir la copia cifrada. Conserva sus datos hasta confirmar que se puede leer en el otro equipo. Si no está disponible, la recuperación depende de las copias ya guardadas.
6. **Comprueba la privacidad.** Un mensaje que caducó, se eliminó o ya se consumió en una sola vista no debe reaparecer. Un cambio en los permisos de un grupo puede limitar el acceso. Si persiste la diferencia, registra la hora aproximada y sigue [cómo informar de un problema](#cómo-informar-de-un-problema).

Leer un mensaje en la web puede retirar el indicador de no leído en el teléfono mientras este todavía recupera el contenido. El estado de lectura y la disponibilidad de una copia cifrada en cada equipo se comprueban por separado.

## Chats y contactos

- **Primer contacto.** Desde **Chats**, pulsa **+** o **Nuevo mensaje** para abrir Contactos. Busca el ID o alias exacto. Al abrir una conversación nueva desde el buscador, solo aparece en tus dispositivos. El contacto la verá si también la abre, si se envía el primer mensaje o si se inicia una llamada. Para agregarlo a tus contactos, usa **Guardar contacto**. Los chats previos se conservan. Si una cuenta privada no aparece por nombre, usa su pase o QR de contacto. El QR de vinculación de dispositivo da acceso a una cuenta y debe permanecer privado.
- **Encontrar conversaciones.** Usa el buscador y elige **Todos**, **Chats** o **Personas**. Fuera de la búsqueda, filtra por **Todos**, **Fijados**, **No leídos** o **Archivados**. El menú de una conversación permite fijar, silenciar o archivar. Archivar conserva el chat.
- **Notas propias.** En Contactos, abre tu conversación personal. Puedes probar mensajes y adjuntos sin escribir a otra persona. Estas notas se sincronizan entre equipos vinculados.
- **Texto y archivos.** Entra al chat, escribe y pulsa enviar. Utiliza el clip para adjuntar, la cámara para una foto y el micrófono para voz. Revisa el archivo, el comentario y la privacidad antes del envío. Toca la imagen para abrir el visor. La descarga y el reenvío dependen de los permisos y del tipo de mensaje.
- **Acciones.** Abre el menú del mensaje para responder, reaccionar, editar o eliminar según las opciones disponibles. Al eliminar, revisa a quién afecta la acción. Si otra persona ya guardó una copia fuera de Nivra, borrarla en el chat no la retira de ese otro lugar.
- **Programar un texto.** Selecciona **Programar** junto al cuadro de escritura. Elige fecha y hora, revisa el pendiente y cancélalo si cambias de idea. El dispositivo que lo programó necesita esa cuenta activa, la aplicación visible y desbloqueada y una conexión. Si esas condiciones no se cumplen a la hora elegida, se intentará al volver.

### Qué significan el reloj y las marcas

| Estado | Qué significa | Qué hacer |
| --- | --- | --- |
| Reloj · Pendiente | El texto sigue en la cola local y falta confirmación del servidor. | Mantén la sesión abierta y recupera la conexión. Si aparece **Reintentar**, usa ese botón para el mismo envío. |
| Una marca · Enviado | El servidor confirmó el envío. | El destinatario puede seguir desconectado. |
| Dos marcas · Entregado | Llegó confirmación de entrega. En un grupo se espera a los destinatarios. | No implica que alguien lo haya leído. |
| Dos marcas de lectura · Leído | Hay confirmaciones de lectura según los permisos de privacidad. | La falta de confirmación no demuestra que la persona no lo leyó. |
| Mensaje sin enviar | El envío requiere revisión. | Comprueba el chat y la conexión. **Descartar mensaje** elimina ese pendiente local. Conserva antes el texto que necesites. |

En el menú de la lista de chats, **Marcar como no leído** crea un recordatorio para tu cuenta. No retira las confirmaciones que ya recibió otra persona. **Marcar como leído** quita el pendiente de lectura. Si vuelve el punto verde, revisa si llegó un mensaje posterior o si otra sesión creó un recordatorio. Al abrir un chat, los mensajes que todavía no se pudieron mostrar requieren su propia comprobación.

### Privacidad y seguridad

- En **Cuenta → Privacidad**, elige la **Caducidad de mensajes nuevos** y guarda los cambios. En el chat, **Privacidad del mensaje → Predeterminado** toma ese ajuste. Para emplear otro plazo, selecciónalo explícitamente. Cambiar la preferencia no modifica los mensajes ya enviados.
- Antes de enviar contenido sensible revisa **Ver una vez**, el reenvío y las capturas. El navegador y algunos dispositivos no pueden impedir todas las capturas. Alguien también puede fotografiar una pantalla.
- En un chat privado abre **Verificar identidad**. Nivra comprueba las llaves conocidas. Para confirmar personalmente la identidad, compara el QR o código por un canal que ya conozcas. Si un cambio de llave resulta inesperado, confirma primero con la persona.
- Para bloquear o desbloquear, usa el menú del contacto y comprueba el estado en las otras sesiones conectadas. Si solo quieres dejar de recibir avisos de ese chat, elige **Silenciar**.
- **Cuenta → Modo Seguro** protege el acceso a la aplicación. El **PIN de pánico** es opcional y tiene consecuencias distintas. Al introducirlo se cierra la cuenta actual y se borran sus datos locales en ese equipo. La otra cuenta guardada se conserva. No lo pruebes con datos que necesites recuperar.

## Grupos, comunidades y difusión

| Si necesitas… | Elige… | Primeros pasos |
| --- | --- | --- |
| Que todos conversen juntos | **Nuevo grupo** | Desde Chats, elige tus contactos, escribe un nombre y confirma. Consulta participantes y permisos en la información del grupo. |
| Organizar varios grupos y enviar novedades | **Comunidades** | Pulsa **Crear comunidad**. Elige los grupos existentes o añádelos después. Los miembros de los grupos incorporados se suman a Avisos. |
| Compartir un texto sin revelar la lista | **Listas de difusión** | Desde el menú de Chats, pulsa **Nueva lista**, escribe el nombre, elige contactos guardados y guarda. Después selecciona la lista y envía el texto. |

En una comunidad, **Avisos de la comunidad** reúne las novedades de los administradores. Cada grupo conserva su historial, sus responsables y sus reglas de acceso. En **Información y miembros** comprueba quién puede invitar o administrar antes de añadir personas.

Guardar una lista de difusión no envía mensajes. Cada destinatario recibe el texto en su conversación privada y responde allí. Revisa **Último envío** y usa **Continuar pendientes** o **Reintentar fallidos** según corresponda. Evita repetir el envío completo si algunos destinatarios ya lo recibieron.

## Mundo e historias

1. En **Mundo**, busca personas por alias, nombre o ID según su visibilidad. Revisa las solicitudes **Recibidas** y **Enviadas**. Puedes aceptar o rechazar las recibidas.
2. Desde **Mundo** o **Historias**, pulsa **Nueva historia**. Prepara el texto o el contenido multimedia y revisa **Audiencia** antes de publicar. Si se dirige a un grupo, comprueba quién pertenece a él.
3. Abre una historia para verla, responder o reaccionar cuando esté permitido. Revisa tus publicaciones en **Mis historias** y utiliza las acciones disponibles para consultar actividad o retirar contenido. En Privacidad puedes revisar si permites que otros vuelvan a publicar tus historias.

## Bóveda, salas y chat incógnito

- **Notas locales.** Abre **Bóveda**, configura o introduce tu PIN local y crea una nota. Pulsa **Bloquear** al terminar. Estas notas y su llave permanecen en el equipo. Cambiar de teléfono o recuperar la cuenta no traslada las notas.
- **Salas.** Pulsa **Crear sala privada**. Revisa participantes, duración y acceso por invitación, PIN o aprobación. Al recibir una invitación, comprueba el origen e introduce el PIN si corresponde. Dentro de la sala puedes compartir mensajes o archivos y, si el servicio está configurado, entrar al audio en vivo.
- **Cerrar la vista o salir.** Cerrar la vista de una sala persistente permite volver si el acceso continúa vigente. **Salir** abandona la sala. Comprueba las opciones de borrado y caducidad antes de hacerlo.
- **Chat incógnito.** Abre la opción desde el menú del chat privado e invita al contacto. Ambos deben estar dentro para escribir. La salida o desconexión de un participante termina la conversación temporal y limpia los mensajes. El otro participante podría conservar capturas.

## Llamadas, video y juegos

1. En un chat privado o de grupo pulsa el teléfono o la cámara. Autoriza el micrófono y, para video, la cámara. El destinatario puede **Aceptar**, **Rechazar** o **Silenciar timbre**. Silenciar el timbre deja abierta la posibilidad de contestar mientras la invitación siga vigente.
2. En llamadas directas compatibles puedes responder con un mensaje rápido. Si ya contestaste en otro dispositivo, continúa allí. En la versión 12, la invitación dura hasta 45 segundos desde el inicio cuando ambos servicios usan la política actualizada. Una sala grupal puede seguir activa después.
3. Durante la llamada, revisa el micrófono, cámara y salida de audio. Si el navegador pide **Activar audio**, pulsa ese control. En grupo, abre **Participantes** o **Fijar video**. Cuando esté disponible, **Compartir pantalla** requiere permiso del sistema. Oculta datos privados antes de empezar y pulsa **Dejar de compartir** al acabar.
4. Puedes minimizar y volver desde la barra de llamada o **Llamadas**. **Colgar** finaliza tu participación. Si la red falla, espera la reconexión. Con poca cobertura, prueba **Seguir solo con audio**.

**Si hay señal de llamada pero no hay audio o video**, comprueba permisos, salida Bluetooth, volumen y si otra aplicación usa la cámara. Prueba una red diferente en uno de los extremos. Las llamadas directas empiezan por WebRTC. La API 12.0.8 permite al equipo que llama solicitar una sala LiveKit cifrada para dos cuando la conexión inicial falla o continúa sin conectar tras unos cinco segundos. Ambos equipos deben admitir el cambio y el servicio debe tener cuota. Si cambia la red, Nivra intenta recuperar primero la conexión directa. Sin TURN, algunas redes móviles, empresariales o Wi-Fi bloquean la conexión entre participantes, aunque el chat y el timbre funcionen. Una conexión directa también puede exponer la dirección IP a la otra parte. Las llamadas de grupo dependen de LiveKit y de la conectividad de cada participante con ese servicio.

### Jugar en una llamada

En una llamada conectada, abre **Juegos**, escoge una partida e invita a los demás. Para participar pulsa **Unirme a la partida**. Si se completaron las plazas puedes seguir el juego desde el panel. Espera tu turno antes de mover. Ocultar el panel permite volver a la partida. El anfitrión puede terminarla y los participantes pueden dejarla.

- **3 en raya**, **4 en línea** y **Cinco en línea** se ganan completando la línea correspondiente.
- En **La última ficha** retira una, dos o tres fichas. Gana quien toma la última. En **Reto de cálculo** se responden cinco preguntas.
- En **Reversi** encierra fichas rivales, en **Hex** une tus bordes y en **Puntos y cajas** cierra cuadrados para repetir turno.
- En **Islas de luz** convierte fichas vecinas y en **Cruce de ecos** suma puntos por los lados que tocan fichas rivales. Estos dos juegos requieren versiones compatibles entre participantes.

Si el panel queda esperando conexión, comprueba que la llamada esté activa y que todos tengan la aplicación actualizada. La traducción de la llamada es opcional y depende de las capacidades del dispositivo.

## Notificaciones

En cada equipo abre **Cuenta → Notificaciones → Comprueba tus notificaciones**. Revisa las cuatro comprobaciones en orden. El permiso, la conexión, el servicio de avisos y el registro del dispositivo pueden fallar por causas diferentes. Si aparece **Activar o reparar avisos**, úsalo y vuelve a comprobar.

| Equipo | Si los avisos solo llegan al abrir Nivra |
| --- | --- |
| Android | En ajustes del sistema revisa el permiso general y los canales de mensajes y llamadas. Comprueba datos en segundo plano, ahorro de batería, No molestar y permisos de pantalla de llamada. Si forzaste la detención, vuelve a abrir la app. |
| Web | Permite las notificaciones para el sitio correcto. Comprueba que el navegador admita avisos en segundo plano y que conserves el perfil y la sesión donde los activaste. |
| Windows | Mantén Nivra en ejecución. Revisa los avisos de Windows y No molestar. Si saliste por completo de la aplicación de escritorio, no recibirá avisos del sistema mientras esté cerrada. |

**Prueba de entrega.** Deja la sesión abierta y bloquea el teléfono sin forzar la detención. Pide a una persona de confianza que envíe un texto y luego llame. Anota si apareció cada aviso antes de abrir Nivra. Repite con datos móviles y Wi-Fi y, para comprobar inactividad, después de varios días. Una comprobación correcta del registro no garantiza que el sistema entregue todos los avisos. Si ocultaste el contenido por privacidad, recibir un aviso genérico puede ser lo previsto.

## Cómo informar de un problema

Anota la plataforma, versión, hora con zona horaria, red, si la pantalla estaba bloqueada y qué dispositivo mostró primero el problema. Describe los pasos y especifica si faltó el aviso, el mensaje, la copia en otro equipo o la marca de lectura. Si adjuntas capturas, oculta nombres, ID, fotos, mensajes y códigos. No incluyas contraseñas, PIN, frases de recuperación, QR de acceso, tokens ni llaves.

## Para quien administra las API

El cliente web, los instaladores y los servicios de la API se distribuyen por separado. Actualizar el cliente no actualiza los dos servicios. El despliegue manual corresponde al operador.

**Versión 12.0.9.** Prepara una copia recuperable antes de servir tráfico y evita mezclar API anteriores con cuentas ya migradas. Revisa las [instrucciones para la actualización](release-12.0.9.md). Comprueba que los nodos comparten la firma de sesiones, la base de datos y la configuración de llamadas. El paso de contraseña antigua a credencial derivada se confirma cuando se valida el acceso. Verifica la entrada con ID, alias y arroba y la recuperación desde un segundo equipo. Para comprobarlo en una API local con datos desechables y avisos externos desactivados, ejecuta `node checks/check-credential-migration.mjs PUERTO --disposable-db`. Esta prueba crea dos cuentas temporales en esa base.

**Versión 12.0.7.** Respalda PostgreSQL y despliega el mismo commit en las dos API. La migración automática `20261230010000_DirectFirstContact` agrega `awaiting_first_contact` en `conversation_participants`. Los chats anteriores siguen visibles. Hasta actualizar ambas API, una réplica antigua podría seguir mostrando los nuevos chats vacíos al destinatario. Verifica con dos cuentas de prueba que buscar y abrir sea privado, que una llamada o mensaje confirmado muestre el chat y que una apertura simultánea reutilice la conversación.

La revisión de la API posterior a `v12.0.3` mantiene los clientes publicados. Respalda PostgreSQL antes de iniciar el primer servicio actualizado. Al arrancar, la API aplica `20261229010000_PushDestinationProgress`. Esta migración añade dos columnas sin modificar mensajes, claves o sesiones.

- `call_push_outbox.CompletedPushTokenIdsJson` guarda los identificadores de los destinos que el proveedor ya aceptó para una invitación. Empieza con una lista vacía.
- `push_tokens.ProviderRejectedAt` registra cuándo el proveedor rechazó una dirección. Empieza sin valor. Durante dos minutos tras el rechazo, los avisos nuevos pueden esperar a que se registre la nueva dirección. Las invitaciones siguen venciendo a los 45 segundos y las confirmaciones de lectura o de respuesta detienen los reintentos correspondientes.

Comprueba que ambos servicios ejecutan el mismo commit de `main`. Si un servicio antiguo procesa un aviso durante la transición, aún puede aplicar la lógica anterior. La aceptación por parte del proveedor indica que recibió la solicitud de envío. Para confirmar la recepción en el teléfono usa la [prueba de entrega](#notificaciones).

### Antes del despliegue

1. Identifica el commit de `main` que corresponde a la entrega y lee sus notas. Comprueba la compatibilidad de clientes anteriores, revisa migraciones y prepara una copia recuperable de PostgreSQL. La API puede aplicar migraciones al arrancar.
2. Confirma que ambos servicios comparten la misma base, almacenamiento persistente de adjuntos, firma durable de sesiones, configuración de Redis y espacio de nombres de tiempo real. Valida los orígenes web permitidos, FCM, Web Push y las credenciales de LiveKit. Conserva secretos en el gestor del proveedor.
3. Revisa los ajustes de cifrado y deja desactivados los laboratorios en producción. Mantén `Ratchet__Enabled=true` y `Ratchet__RequireHybrid=true`. Para operar sin TURN no actives el modo de solo relé. El protocolo de llamadas de esta serie es 2.

### Desplegar y comprobar

1. Si las migraciones permiten que coexistan ambas versiones, despliega un nodo de la API y verifica su estado antes de actualizar el segundo al mismo commit. Si las versiones son incompatibles, planifica el cambio coordinado y la recuperación de la base de datos.
2. Consulta `/health` y `/health/ready` por HTTPS en ambos servicios. Desde la raíz del repositorio, el siguiente comando compara los dos orígenes configurados y su compatibilidad.

   ```powershell
   pwsh -NoProfile -File tools/check-api-cluster.ps1 -ExpectedCallProtocol 2
   ```

3. Comprueba la versión de cada nodo, la huella compartida, base de datos, almacenamiento, Redis, firma, `apiFailoverReady` y `multiInstanceReady`. Una alerta de `webrtcRelayConfigured` desactivado es coherente con el funcionamiento sin TURN. Verifica por separado `groupCallsConfigured` y los servicios de avisos.
4. Contrasta la versión web en `/assets/release.json` con el canal de actualizaciones en `/updates/latest.json` y la publicación prevista. Descarga los instaladores y compara tamaños y sumas. El compilador y el procedimiento de publicación están en [el README](../README.md) y [la guía de actualizaciones](release-update-feed.md).
5. Con cuentas de prueba, abre dos sesiones de una cuenta y otra de un contacto. Desconecta el teléfono receptor. Envía texto y foto, lee en la web y reconecta el teléfono. Comprueba contenido, orden, ausencia de duplicados y marcas de lectura. Repite en sentido contrario y con un envío interrumpido. Ensaya bloqueo y desbloqueo, caducidad predeterminada, avisos con pantalla apagada, llamadas directas entre redes distintas y una llamada grupal.
6. Si un nodo no conserva sesiones o pierde eventos, detén el despliegue y revisa la configuración compartida. No borres el almacenamiento de los usuarios ni cambies las llaves de firma para corregir un fallo de sincronización. Antes de revertir una versión confirma que sigue siendo compatible con el esquema de datos.

### Alcance de seguridad

Los mensajes privados usan cifrado de extremo a extremo con Double Ratchet y un intercambio híbrido X25519 y ML-KEM-768. La integración es propia de Nivra y queda pendiente una auditoría independiente. Los servicios necesitan datos operativos para enrutar entregas, avisos y llamadas. No presupongas anonimato ni ausencia de metadatos. Revisa [identidad y recuperación](account-identity-recovery-9.1.0.md) y [preparación de seguridad](../nivra-app/docs/security-production-readiness.md) antes de cambiar la configuración.

## Estado y pruebas

La [versión 12.0.9](release-12.0.9.md) pasó 2.203 pruebas en Chrome, 114 unitarias de Android, 29 en el emulador y 21 de coherencia de las versiones. El APK firmado se instaló sobre 12.0.8 y abrió sin cambiar la fecha original de instalación. En cuatro clientes con PostgreSQL se verificaron 32 mensajes con todas las sesiones conectadas y 38 en el ensayo con cortes. La prueba de restauración en un navegador vacío usó almacenamiento y cifrado reales con respuestas simuladas. Para comprobar la entrega en reposo prolongado se necesitan teléfonos físicos.

La [versión 12.0.8](release-12.0.8.md) pasó 2.170 pruebas en Chrome, 114 unitarias de Android y 28 en el emulador de Android 16. La actualización sobre 12.0.7 conservó la fecha de instalación y la aplicación abrió. Se comprobaron el historial antiguo con operaciones pendientes en SQLite, las llamadas y los avisos nativos en una instalación de laboratorio separada. También pasaron 335 controles de la API sobre autenticación, llamadas, historial, notificaciones y seguridad, 100 pruebas de integración y escritorio, 24 del canal de actualizaciones y 21 de los paquetes.

Con una API y PostgreSQL locales, dos cuentas de prueba (antigua y nueva) accedieron desde otra sesión por ID, alias y @alias. La carga se midió por separado para respetar el límite de 20 solicitudes de autenticación por minuto. Entre 1.200 mensajes sintéticos se realizaron 160 lecturas de 100 mensajes, con 16 solicitudes simultáneas. En la última ejecución la mediana fue de 1.006 ms y el percentil 95 fue de 1.287 ms. Estas cifras miden la consulta de mensajes pendientes en el laboratorio. La recepción física, la cobertura móvil y la capacidad del servidor de producción requieren mediciones propias.

La [versión 12.0.7](release-12.0.7.md) identifica Nivra con una N dentro de una burbuja. Puedes elegir el acabado en **Cuenta → Apariencia**. Pasaron las 145 comprobaciones de los iconos, incluida la compilación de recursos de Android. Se repitió la prueba de cuatro sesiones en el laboratorio. Cada sesión recibió los 32 mensajes con conexión y los 38 del escenario con cortes, sin duplicados. La tabla de resultados de versiones anteriores detalla ambos escenarios.

En la 12.0.7 también pasaron 2.156 pruebas del cliente, 113 de Android, 100 de escritorio e integración y 19 de versión y distribución. La entrada, el acceso y la recuperación se comprobaron en modo claro y oscuro. La descarga inicial de la web mide 2,01 MB, unos 14,64 kB por encima del objetivo de compilación.

En la [versión 12.0.6](release-12.0.6.md) pasaron 2.156 pruebas del cliente en Chrome. Se probaron la apertura privada simultánea, la primera llamada, el primer mensaje y las reconexiones con PostgreSQL y SignalR locales. Las pruebas de llamadas incluyeron audio y video entre pares WebRTC locales. La transferencia de mensajes antiguos exige que quede una copia que pueda abrirse.

La [versión 12.0.5](release-12.0.5.md) separa la cola del historial, recupera registros antiguos con metadatos incompletos y corrige el recorrido de páginas en Android. Pasaron 2.143 pruebas del cliente y 113 pruebas unitarias de Android. En pruebas con dos envíos del mismo texto se confirmó primero el segundo. Solo se retiró de la cola el envío confirmado. Se repitieron los escenarios de cuatro sesiones conectadas y con interrupciones. También pasaron 53 controles de avisos, 58 de seguridad del historial y 50 de seguridad general con datos sintéticos.

En el emulador Android 36, el primer recorrido falló al comprobar el ocultamiento del nombre durante una llamada. La comprobación pasó dos veces por separado y después pasaron las 12 pruebas juntas. Sigue pendiente medir la entrega real de Firebase tras varios días sin abrir la app en un teléfono físico.

En la versión 12.0.4 se repitieron las pruebas de cliente, los dos escenarios de cuatro sesiones y los controles de avisos. La tabla también conserva los resultados de carga, registro y llamadas de la revisión 12.0.3. iOS sigue pendiente. Para aplicar las correcciones de avisos, lecturas e historial, sigue las [instrucciones de despliegue](#para-quien-administra-las-api).

| Área evaluada | Resultado reproducido en un entorno aislado |
| --- | --- |
| Interfaz y lógica del cliente | Pasaron 2.135 pruebas en Chrome sin interfaz gráfica. El paquete inicial web mide 2,01 MB y supera en 14,23 kB el objetivo de compilación. En la vista móvil, minimizar una llamada y abrir un chat con un margen de sistema de 32 px reservó ese espacio una sola vez. |
| Registro y perfil | Se probaron altas por ID y alias, cambio de alias con el nombre vacío, conflictos, edición parcial y reingreso por ID o alias. |
| Teléfono conectado | Con tres sesiones de una misma cuenta y otra de un contacto, las cuatro recibieron la conversación completa de 28 textos y cuatro fotos. Se comparó cada foto descifrada byte por byte. Al leer desde web, teléfono o escritorio, las tres sesiones actualizaron únicamente los mensajes marcados. El siguiente mensaje siguió sin leer. |
| Teléfono desconectado | En otra conversación de prueba con historial previo, las cuatro sesiones terminaron con los 38 mensajes previstos. Tras dos interrupciones, la web recuperó 29 mensajes y la sesión móvil recuperó 37 sin duplicarlos. |
| Android y Windows | Pasaron 109 pruebas unitarias de Android para distribución, 12 en el emulador y 57 de Windows. Electron abrió el módulo de cifrado, recuperó el historial y repitió un envío con el mismo identificador en un perfil aislado. |
| Avisos en 12.0.4 | Pasaron 53 controles del servidor con proveedor simulado. En el emulador se probaron avisos locales con la interfaz cerrada, registros con varios días de antigüedad simulada y una segunda cuenta pendiente mientras se reintentaba la primera. Falta medir la entrega de Firebase en equipos físicos tras días de reposo. |
| Entrega y lectura | Pasaron 38 comprobaciones de envío, reintento y confirmaciones con PostgreSQL y 36 de historial. Dos sesiones confirmaron simultáneamente los mismos 96 mensajes en 24 ms. Una tercera recuperó el conjunto exacto. El mensaje siguiente siguió sin leer. |
| Carga | 480 solicitudes para 240 mensajes distintos, con hasta 16 solicitudes simultáneas, tardaron 2,529 segundos. Hubo cero errores, pérdidas y duplicados en esta ejecución. |
| Sincronización | Con 4.098 sobres cifrados que compartían fecha, la mediana de 15 consultas fue de 12,3 ms. Las 32 lecturas con concurrencia de ocho terminaron sin errores. Se recuperó también una copia anterior al último punto de sincronización. |
| Avisos | Pasaron 37 controles de privacidad y entrega con un proveedor simulado. Tras seis días de inactividad simulada, el proveedor rechazó una dirección durante una llamada. Al renovar el registro, aceptó la invitación y dos mensajes una sola vez en la dirección nueva, sin repetir avisos en los otros ocho destinos. También se probaron bajas voluntarias, sesiones caducadas y cerradas, lecturas y respuestas durante la entrega. |
| Llamadas | En tres rondas en Chrome sin TURN se probaron voz, paso a video, apagado y sustitución de cámara y dos reinicios ICE por ronda. En cada grupal, dos clientes mantuvieron el audio y el video al salir el tercero. Al volver, los tres recibieron las 12 pistas cifradas. Las fuentes de audio y video eran simuladas. |
| Cifrado | Se comprobó la interoperabilidad entre el cliente y .NET con PostgreSQL durante ocho turnos de intercambio híbrido, incluida la retirada de claves de un solo uso. |

Las sesiones de teléfono, web y escritorio de las pruebas de entrega fueron clientes de laboratorio con datos sintéticos, PostgreSQL y SignalR locales. La capacidad en producción depende de los servidores y las redes. Queda por confirmar la recepción en teléfonos físicos tras varios días, el cambio entre operadores y Wi‑Fi durante una llamada y la actualización gradual de las dos API. Sin TURN, algunas redes impiden la conexión directa. Antes de recomendar la actualización a todo el mundo, sigue la prueba de aceptación de [despliegue](#desplegar-y-comprobar).
