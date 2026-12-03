/**
 * Estado del bot: horario, un chat por cliente con sus mensajes, pausas y enlaces
 * de carrito enviados. Se guarda en un archivo y se respalda en el backend.
 */
const REACTIVACION_MS = 10 * 60 * 1000;
const MAX_CHATS = 200;
const MAX_MENSAJES = 200;
const MAX_ENLACES = 500;

const CONFIG_INICIAL = { siempre: true, inicio: "08:00", fin: "20:00" };
const HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

const horaLima = (fecha) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Lima",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(fecha);

function dentroDeHorario(config, fecha) {
  if (config.siempre || config.inicio === config.fin) return true;
  const h = horaLima(fecha);
  return config.inicio < config.fin
    ? h >= config.inicio && h < config.fin
    : h >= config.inicio || h < config.fin; // horario que cruza la medianoche
}

function crearEstado({ leer = () => null, escribir = () => {}, ahora = Date.now } = {}) {
  let datos = { config: { ...CONFIG_INICIAL }, chats: {}, enlaces: [] };

  function importar(origen) {
    if (!origen || typeof origen !== "object") return;
    datos = {
      config: { ...CONFIG_INICIAL, ...origen.config },
      chats: origen.chats || {},
      enlaces: Array.isArray(origen.enlaces) ? origen.enlaces : [],
    };
  }
  importar(leer());

  /** Une un respaldo con lo que este servidor ya tenga, sin perder nada de ninguno. */
  function fusionar(origen) {
    if (!origen || typeof origen !== "object") return;
    const refs = new Set(datos.enlaces.map((e) => e.ref));
    datos.enlaces = [...datos.enlaces, ...(origen.enlaces || []).filter((e) => !refs.has(e.ref))]
      .sort((a, b) => b.fecha - a.fecha)
      .slice(0, MAX_ENLACES);
    datos.chats = { ...origen.chats, ...datos.chats };
    if (!datos.config.editado && origen.config) datos.config = { ...CONFIG_INICIAL, ...origen.config };
    guardar();
  }

  function guardar() {
    const ids = Object.keys(datos.chats);
    if (ids.length > MAX_CHATS) {
      ids.sort((a, b) => datos.chats[a].actualizado - datos.chats[b].actualizado)
        .slice(0, ids.length - MAX_CHATS)
        .forEach((id) => delete datos.chats[id]);
    }
    escribir(datos);
  }

  function chat(id, info = {}) {
    const actual = (datos.chats[id] ||= {
      id,
      nombre: "",
      telefono: null,
      pausado: false,
      origenPausa: null,
      reactivacion: "AUTO",
      pausadoHasta: null,
      actualizado: ahora(),
      mensajes: [],
    });
    if (info.nombre) actual.nombre = info.nombre;
    if (info.telefono) actual.telefono = info.telefono;
    return actual;
  }

  function agregarMensaje(id, emisor, texto, analisis = null) {
    const c = chat(id);
    c.mensajes.push({ id: `${ahora()}-${c.mensajes.length}`, emisor, texto, fecha: ahora(), analisis });
    c.mensajes = c.mensajes.slice(-MAX_MENSAJES);
    c.actualizado = ahora();
    guardar();
  }

  /** origen: CLIENTE (pidió asesor), ASESOR (respondió desde el teléfono) o PANEL. */
  function pausar(id, origen) {
    const c = chat(id);
    c.pausado = true;
    c.origenPausa = origen;
    c.pausadoHasta = c.reactivacion === "AUTO" ? ahora() + REACTIVACION_MS : null;
    guardar();
  }

  function reactivar(id) {
    Object.assign(chat(id), { pausado: false, origenPausa: null, pausadoHasta: null });
    guardar();
  }

  function estaPausado(id) {
    const c = chat(id);
    if (c.pausado && c.pausadoHasta && ahora() >= c.pausadoHasta) reactivar(id);
    return c.pausado;
  }

  function definirReactivacion(id, modo) {
    if (modo !== "AUTO" && modo !== "MANUAL") return;
    const c = chat(id);
    c.reactivacion = modo;
    if (c.pausado) c.pausadoHasta = modo === "AUTO" ? ahora() + REACTIVACION_MS : null;
    guardar();
  }

  /** Respuesta escrita por una persona desde el teléfono: pausa el bot y reinicia los 10 minutos. */
  function mensajeAsesor(id, texto) {
    pausar(id, "ASESOR");
    // Solo se guarda el texto de chats que ya escribieron al bot
    if (chat(id).mensajes.length) agregarMensaje(id, "ASESOR", texto);
  }

  function definirConfig(nueva) {
    const { siempre, inicio, fin } = nueva || {};
    if (typeof siempre !== "boolean" || !HORA.test(inicio) || !HORA.test(fin)) {
      throw new Error("Horario no válido.");
    }
    datos.config = { siempre, inicio, fin, editado: true };
    guardar();
  }

  function registrarEnlace(enlace) {
    datos.enlaces = [{ ...enlace, fecha: ahora() }, ...datos.enlaces].slice(0, MAX_ENLACES);
    guardar();
  }

  function panel() {
    Object.keys(datos.chats).forEach(estaPausado);
    return {
      config: datos.config,
      abierto: dentroDeHorario(datos.config, new Date(ahora())),
      ahora: ahora(),
      chats: Object.values(datos.chats)
        .filter((c) => c.mensajes.length)
        .sort((a, b) => b.actualizado - a.actualizado),
      enlaces: datos.enlaces,
    };
  }

  return {
    chat,
    agregarMensaje,
    pausar,
    reactivar,
    estaPausado,
    definirReactivacion,
    mensajeAsesor,
    definirConfig,
    registrarEnlace,
    panel,
    guardar,
    fusionar,
    exportar: () => datos,
    abierto: () => dentroDeHorario(datos.config, new Date(ahora())),
    config: () => datos.config,
  };
}

module.exports = { REACTIVACION_MS, crearEstado, dentroDeHorario, horaLima };
