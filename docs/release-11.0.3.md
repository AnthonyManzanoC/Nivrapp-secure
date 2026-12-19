# NIVRAPP 11.0.3

19 de diciembre de 2026 · Android build 73

## Chats y navegación

- El buscador encuentra conversaciones guardadas por nombre, alias o ID aunque falle la conexión. Los chats protegidos quedan fuera de la búsqueda por identificador. La lista de recientes muestra el nombre y un botón para quitar cada entrada.
- Al borrar una consulta se conserva el filtro. Al salir se cierra la búsqueda y se descartan las respuestas tardías. Una búsqueda pendiente de otra cuenta ya no puede abrir una conversación en la sesión nueva.
- Un segundo toque durante la animación ya no cancela el cambio de pestaña. Al volver del segundo plano se puede deslizar de nuevo aunque siga pendiente el cierre de una fila anterior.

## Llamadas y juegos

- Al colgar, una confirmación tardía ya no deja el registro en otra cuenta ni bloquea el botón de colgar de la llamada siguiente. Se descartan llamadas finalizadas al reanudar y se aísla el registro local por cuenta.
- Si se llena la caché local, la llamada puede continuar. Los registros antiguos sin una cuenta identificable se conservan sin incorporarlos a otras cuentas.
- El catálogo muestra diez juegos. Islas de luz y Cruce de ecos requieren versiones compatibles entre los participantes. En 4 en línea se puede tocar cualquier punto de una columna. Reversi indica las jugadas disponibles y cuenta las fichas después de cada movimiento. Se filtran los toques duplicados mientras llega la actualización de la partida.

## Mensajes programados

- El selector ofrece el primer minuto válido. Si cambia la zona horaria antes de confirmar, se pide revisar la hora local. Al bloquear la aplicación o cambiar de conversación se cierra el diálogo.
- La programación se guarda en el dispositivo. El envío requiere una sesión abierta, desbloqueada y con conexión.

## Verificación y despliegue

- Pasaron 1.965 pruebas en Chrome, 85 pruebas unitarias de Android, 106 pruebas de Node y 50 controles de seguridad por HTTP. El recorrido visual con contactos ficticios generó 122 capturas de móvil y escritorio.
- Las 305 comprobaciones de acceso, notificaciones, bloqueos, llamadas e historial y los 31 escenarios de conmutación entre servidores se ejecutaron con datos aislados.
- En PostgreSQL local, 480 solicitudes con hasta 16 simultáneas dejaron 240 mensajes únicos sin pérdidas ni duplicados. Dos sesiones recibieron las lecturas privadas por SignalR y una tercera del contacto quedó fuera. El cliente completó ocho intercambios cifrados con la API y claves híbridas ML-KEM.
- Se repitió la carga en otra base aislada con el mismo resultado de entrega. Los lotes de 480 solicitudes tardaron 2,67 y 5,35 segundos. Con 4.098 sobres cifrados que compartían la misma marca de tiempo, las medianas de 15 lecturas fueron 13,5 y 23,5 ms. En cada ejecución se completaron otras 32 lecturas con hasta ocho simultáneas sin errores.
- Pasaron nueve pruebas de interoperabilidad y manejo de claves. Cubrieron el envío simultáneo, la reapertura de sesiones, los mensajes fuera de orden, el rechazo de datos alterados y la protección frente a reenvíos duplicados.
- Se usaron cuentas de prueba. El ensayo local no mide la capacidad en producción ni garantiza avisos después de días de inactividad en cada modelo de teléfono.
- Sin migraciones nuevas respecto a 11.0.2. Para las llamadas directas en redes restrictivas se necesita configurar TURN. Para recibir avisos en segundo plano se necesitan permisos, un servicio de envío activo y conectividad.
- El APK de producción firmado mantiene el nombre de descarga histórico terminado en `-debug.apk`. El instalador de Windows se distribuye sin firma Authenticode.
